// One-time orders paid through QuickBooks Payments (used when
// PAYMENTS_PROVIDER=quickbooks). Stripe still holds the catalogue: prices come
// from the Stripe products and flavor/size prices from Admin → Catalogue,
// exactly as Stripe Checkout charges them. Nothing price-related is taken
// from the browser.
//
// The browser sends the card to Intuit itself and gets back a one-time card
// token, so card numbers never reach this server. This endpoint checks the
// cart (menu, pickup location, stock), works out the total, charges the token
// and saves the order.
//
// POST { items, pickup_location_id, referral_code?, card_token, attempt_id,
//        expected_total?, cardholder_name?, guest_email?, guest_name? }
//   With a Bearer token: the signed-in customer (Club discount, referral).
//   Without one: guest checkout (guest_email required, no discounts).
// → { ok: true, order_id, test } | { error, charge_state, ... }
//
// charge_state tells the page what happened to the money:
//   not_charged  nothing was charged (or it was refunded) — fixing and retrying is safe
//   declined     the card was declined
//   uncertain    we couldn't confirm — retry with the SAME attempt_id and token,
//                which Intuit answers with the original result (no double charge)
//   charged      money was taken but the order needs a person to sort it out
import Stripe from 'stripe';
import { setCors, serviceClient, getRequestUser, findOrCreateUserByEmail } from '../_lib/auth.js';
import { MEMBER_STATUSES, CLUB_DISCOUNT_PCT, activePickupLocations, CLUB_ONLY_LOCATION_ERROR } from '../_lib/club.js';
import { getActiveMenu, menuProblem } from '../_lib/menu.js';
import crypto from 'crypto';
import { applyMemberOrderPerks, notifyOrderPlaced, sendOrderReceipt, recordReferral, stockProblem, variationDeltas, cartItemsProblem } from '../_lib/orders.js';
import { paymentsProvider, qbConfigured, QB_IS_TEST, createCharge, refundCharge, centsToAmount, qbErrorMessage } from '../_lib/qb.js';

// Stolen-card testing: after this many failed (or unfinished) attempts in an
// hour from one address, email or account, new attempts are refused.
const MAX_FAILED_PER_HOUR = 5;
const MIN_CHARGE_CENTS = 50;

const isEmail = s => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(s || ''));
const cleanName = s => String(s || '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 120) || null;
const fmtMoney = c => '$' + (c / 100).toFixed(2);

// What a "Check payment" retry must match: same buyer, same card token, same
// basket and pickup. The page re-sends the identical request, so anything
// different is not a genuine retry.
function attemptFingerprint({ who, cardToken, items, pickup }) {
  const basket = items.map(i => [i.stripe_product_id, i.variation_name || '', i.quantity]).sort((a, b) => String(a).localeCompare(String(b)));
  return crypto.createHash('sha256').update(JSON.stringify([who, cardToken, basket, pickup || null])).digest('hex');
}
const MAX_RESUMES = 5;

function clientIp(req) {
  return String(req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || '').split(',')[0].trim() || null;
}

// Counts failed + still-pending attempts in the last hour, including this
// one (already written as pending), so parallel requests can't all slip past.
// Basket mistakes ('invalid') don't count. Signed-in attempts are limited by
// account + address; guest attempts by email + address, and guest rows carry
// no account id, so nobody can lock a customer's account out by trying
// cards as a guest with their email.
async function tooManyAttempts(sb, { ip, email, userId }) {
  const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const failed = () => sb.from('qb_charge_attempts').select('id', { count: 'exact', head: true })
    .in('outcome', ['pending', 'declined', 'error', 'uncertain']).gte('created_at', since);
  const checks = [];
  if (ip) checks.push(failed().eq('ip', ip));
  if (userId) checks.push(failed().eq('user_id', userId));
  else if (email) checks.push(failed().eq('email', email).is('user_id', null));
  const results = await Promise.all(checks);
  if (results.some(r => r.error)) throw new Error('attempt count failed');
  return results.some(r => (r.count || 0) > MAX_FAILED_PER_HOUR);
}

export default async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const fail = (status, error, charge_state = 'not_charged', extra = {}) =>
    res.status(status).json({ error, charge_state, ...extra });

  if (paymentsProvider() !== 'quickbooks' || !qbConfigured()) {
    return fail(404, 'Card payments through QuickBooks are not turned on.');
  }
  const secretKey = process.env.STRIPE_SECRET_KEY;
  const sb = serviceClient();
  if (!secretKey || !sb) return fail(500, 'Server is not configured');

  const { items, referral_code, card_token, attempt_id, expected_total } = req.body || {};
  const itemsBlock = cartItemsProblem(items);
  if (itemsBlock) return fail(400, itemsBlock);
  if (!card_token || typeof card_token !== 'string' || card_token.length > 200) return fail(400, 'Card details are missing.');
  if (!attempt_id || !/^[A-Za-z0-9-]{8,40}$/.test(String(attempt_id))) return fail(400, 'Please refresh and try again.');

  let attemptRowId = null;
  let chargeStarted = false;
  let resumingRequest = false; // mirrors `resuming` for the catch block below
  let capturedChargeId = null;
  const setAttempt = async fields => {
    if (!attemptRowId) return;
    const { error } = await sb.from('qb_charge_attempts').update(fields).eq('id', attemptRowId);
    if (error) console.error('[qb-charge] could not update attempt:', error.message);
  };

  try {
    // ── Who is buying ──────────────────────────────────────────────────────────
    // The account comes only from the session token, never the body. Without
    // a token this is guest checkout, which resolves the account by email.
    const authUser = await getRequestUser(req, sb);
    if (!authUser && req.headers['authorization']) {
      return fail(401, 'Your session expired — please sign in again to check out.');
    }
    let userId, customerEmail, customerName;
    if (authUser) {
      userId = authUser.id;
      customerEmail = authUser.email || null;
      const { data: profile } = await sb.from('profiles').select('first_name, last_name').eq('user_id', userId).maybeSingle();
      customerName = cleanName([profile?.first_name, profile?.last_name].filter(Boolean).join(' ')) || cleanName(req.body.cardholder_name);
    } else {
      const guestEmail = String(req.body.guest_email || '').toLowerCase().trim();
      if (!guestEmail) return fail(400, 'Email is required');
      if (!isEmail(guestEmail) || guestEmail.length > 200) return fail(400, 'Invalid email address');
      customerEmail = guestEmail;
      customerName = cleanName(req.body.guest_name) || cleanName(req.body.cardholder_name);
    }

    // A retry of a request that already went through (the reply was lost on
    // the way back): hand back that order instead of re-checking the cart,
    // whose stock that very order has already taken.
    const { data: priorRows, error: priorRowsErr } = await sb.from('qb_charge_attempts').select('charge_id, outcome, fingerprint, amount_cents, created_at')
      .eq('request_id', String(attempt_id));
    if (priorRowsErr) {
      // Without this request's history we can't rule out an earlier charge
      return fail(502, 'We couldn’t confirm your payment. Tap “Check payment” to try again — you won’t be charged twice.', 'uncertain');
    }
    const priorCharge = (priorRows || []).find(r => r.outcome === 'captured' && r.charge_id)?.charge_id;
    if (priorCharge) {
      const { data: prior, error: priorErr } = await sb.from('orders').select('id, user_id, customer_email, is_test').eq('qb_charge_id', priorCharge).maybeSingle();
      if (priorErr) {
        // Can't tell whether this charge has its order yet — don't guess
        return fail(502, 'We couldn’t confirm your payment. Tap “Check payment” to try again — you won’t be charged twice.', 'uncertain');
      }
      if (prior && (authUser ? prior.user_id === userId : prior.customer_email === customerEmail)) {
        return res.json({ ok: true, order_id: prior.id, test: prior.is_test });
      }
      if (prior) {
        return fail(409, 'This payment was already processed. Please refresh the page.', 'charged');
      }
      // Charged but no order saved yet: handled below as an unresolved attempt,
      // which replays the charge with Intuit and saves the order
    }

    // "Check payment" after an unconfirmed charge: the card may already have
    // been charged for this request, so it goes straight back to Intuit with
    // the same Request-Id. It skips the limit and the menu/stock checks (the
    // basket passed them when it was charged) and can never come back as
    // "not charged" before Intuit has answered.
    const fingerprint = attemptFingerprint({ who: userId || customerEmail, cardToken: card_token, items, pickup: req.body.pickup_location_id });
    const prior = priorRows || [];
    const recent = r => Date.now() - new Date(r.created_at).getTime() < 60 * 60 * 1000;
    // Unresolved = marked uncertain, or a charge that was started (amount set)
    // but never recorded an outcome (e.g. the "uncertain" write itself failed).
    // Once Intuit has given a definite answer for this request, nothing is
    // resumable any more.
    const settled = prior.some(r => ['declined', 'refunded'].includes(r.outcome));
    const unresolved = settled ? [] : prior.filter(r => r.outcome === 'uncertain' || r.outcome === 'captured'
      || (r.outcome === 'pending' && r.amount_cents != null));
    if (unresolved.some(r => r.fingerprint !== fingerprint)) {
      // Same request id, different buyer/card/basket: not a real retry
      return fail(409, 'We couldn’t confirm your earlier payment. Please contact us before trying again so you aren’t charged twice.', 'charged');
    }
    const resuming = unresolved.some(recent);
    if (unresolved.length && !resuming) {
      // Unconfirmed for over an hour: never re-check it as a fresh payment
      return fail(409, 'We couldn’t confirm your earlier payment. Please contact us before trying again so you aren’t charged twice.', 'charged');
    }
    if (resuming && prior.length > MAX_RESUMES) {
      return fail(409, 'We still couldn’t confirm your payment. Please contact us before trying again so you aren’t charged twice.', 'charged');
    }
    resumingRequest = resuming;

    // ── Card-testing limit ────────────────────────────────────────────────────
    const ip = clientIp(req);
    const { data: attemptRow, error: attemptErr } = await sb.from('qb_charge_attempts').insert({
      request_id: String(attempt_id), fingerprint, ip, email: customerEmail, user_id: userId || null, outcome: 'pending', is_test: QB_IS_TEST,
    }).select('id').single();
    if (attemptErr) throw new Error('could not record attempt: ' + attemptErr.message);
    attemptRowId = attemptRow.id;
    if (!resuming && await tooManyAttempts(sb, { ip, email: customerEmail, userId })) {
      await setAttempt({ outcome: 'error' });
      return fail(429, 'Too many card attempts. Please wait an hour and try again, or contact us to order.');
    }
    const notCharged = async (status, error, extra) => {
      if (resuming) {
        await setAttempt({ outcome: 'uncertain' });
        return fail(409, 'We couldn’t confirm your earlier payment. Please contact us before trying again so you aren’t charged twice.', 'charged');
      }
      await setAttempt({ outcome: 'invalid' });
      return fail(status, error, 'not_charged', extra);
    };

    // ── Cart checks (same rules as Stripe Checkout) ───────────────────────────
    if (!resuming) {
      const menuBlock = menuProblem(await getActiveMenu(sb), items);
      if (menuBlock) { await setAttempt({ outcome: 'invalid' }); return res.status(menuBlock.status).json({ ...menuBlock.body, charge_state: 'not_charged' }); }
    }

    let hasClubAccess = false; // member or admin — 5% off and the Club-only locations
    if (authUser) {
      const [{ data: memberRow }, { data: adminRow }] = await Promise.all([
        sb.from('club_members').select('status').eq('user_id', userId).maybeSingle(),
        sb.from('admins').select('user_id').eq('user_id', userId).maybeSingle(),
      ]);
      hasClubAccess = MEMBER_STATUSES.includes(memberRow?.status) || !!adminRow;
    }

    let pickupLocationName = null;
    const activeLocs = await activePickupLocations(sb);
    if (activeLocs.length) {
      const chosen = activeLocs.find(l => l.id === req.body.pickup_location_id);
      if (!chosen) return notCharged(400, 'Please choose a pickup location.');
      if (chosen.club_only && !hasClubAccess) return notCharged(400, CLUB_ONLY_LOCATION_ERROR);
      pickupLocationName = chosen.name;
    }

    const { deltas, error: variationError } = await variationDeltas(sb, items);
    if (variationError) return notCharged(400, variationError);
    const stockBlock = resuming ? null : await stockProblem(sb, items);
    if (stockBlock) return notCharged(400, stockBlock);

    // ── Prices from the catalogue ─────────────────────────────────────────────
    const stripe = new Stripe(secretKey);
    const products = await Promise.all(items.map(i => stripe.products.retrieve(i.stripe_product_id, { expand: ['default_price'] })));
    const lines = products.map((product, idx) => {
      const item = items[idx];
      const price = product.default_price;
      if (!price || price.currency !== 'usd' || typeof price.unit_amount !== 'number') {
        throw Object.assign(new Error(`No usable price for product ${product.id}`), { customer: 'An item in your basket can’t be bought right now. Please remove it and try again.' });
      }
      const variation = item.variation_name || '';
      const delta = variation ? deltas.get(item.stripe_product_id + '|' + variation) : 0;
      return {
        stripe_product_id: product.id,
        variation_name: variation || null,
        product_name: variation ? `${product.name} — ${variation}` : product.name,
        quantity: item.quantity,
        unit_amount: Math.max(0, price.unit_amount + delta),
      };
    });
    const subtotal = lines.reduce((sum, l) => sum + l.unit_amount * l.quantity, 0);

    // ── Discount: Club 5%, otherwise a referral first order ──────────────────
    let discountPct = 0;
    let referral = null;
    if (hasClubAccess) {
      discountPct = CLUB_DISCOUNT_PCT;
    } else if (authUser && referral_code && process.env.STRIPE_REFERRAL_REG_COUPON) {
      const { data: codeRow } = await sb.from('referral_codes').select('user_id, code')
        .eq('code', String(referral_code).trim().toUpperCase()).maybeSingle();
      if (codeRow && codeRow.user_id !== userId) {
        const { count } = await sb.from('orders').select('id', { count: 'exact', head: true })
          .eq('user_id', userId).eq('is_test', false);
        if (count === 0) {
          const coupon = await stripe.coupons.retrieve(process.env.STRIPE_REFERRAL_REG_COUPON).catch(() => null);
          if (coupon?.valid && coupon.percent_off) {
            discountPct = coupon.percent_off;
            referral = codeRow.code;
          }
        }
      }
    }
    const total = subtotal - Math.round(subtotal * discountPct / 100);
    if (total < MIN_CHARGE_CENTS) return notCharged(400, 'The order total is too small to pay by card.');
    // The customer only pays the amount they were shown
    if (expected_total !== undefined && expected_total !== null && Number(expected_total) !== total) {
      return notCharged(409, `Your total is now ${fmtMoney(total)}. Please check your basket and try again.`, { total_changed: true, total });
    }

    // Guests get an account (like Stripe guest checkout) before the card is charged
    if (!userId) {
      const { user } = await findOrCreateUserByEmail(sb, customerEmail, customerName, 'guest_checkout');
      userId = user.id; // (the attempt row stays without an account id — see tooManyAttempts)
    }

    // ── Charge the card ───────────────────────────────────────────────────────
    // attempt_id is the idempotency key: the same request again gets Intuit's
    // original answer instead of a second charge.
    await setAttempt({ amount_cents: total });
    chargeStarted = true;
    let charge;
    try {
      charge = await createCharge(sb, { cents: total, cardToken: card_token, requestId: attempt_id });
    } catch (err) {
      // Thrown before anything was sent (no connection / token refresh failed)
      console.error('[qb-charge] charge not sent:', err.message);
      if (resuming) {
        await setAttempt({ outcome: 'uncertain' });
        return fail(502, 'We still couldn’t confirm your payment. Tap “Check payment” again in a minute — you won’t be charged twice.', 'uncertain');
      }
      await setAttempt({ outcome: 'error' });
      return fail(503, err.code === 'not_connected'
        ? 'Card payments are not set up yet. Please try again later.'
        : 'We couldn’t reach the card processor. Your card was not charged — please try again.');
    }

    const status = charge.data?.status;
    if (charge.uncertain || (resuming && !charge.ok && status !== 'DECLINED')) {
      await setAttempt({ outcome: 'uncertain' });
      console.error('[qb-charge] outcome unknown for', attempt_id, charge.status, qbErrorMessage(charge.data));
      return fail(502, 'We couldn’t confirm your payment. Tap “Check payment” to try again — you won’t be charged twice.', 'uncertain');
    }
    if (!charge.ok || status !== 'CAPTURED') {
      await setAttempt({ outcome: 'declined', charge_id: charge.data?.id ? String(charge.data.id) : null });
      console.warn('[qb-charge] not captured:', charge.status, status || '', qbErrorMessage(charge.data));
      return fail(402, `Your card was declined: ${qbErrorMessage(charge.data)}`, 'declined');
    }

    const chargeId = String(charge.data.id);
    capturedChargeId = chargeId;
    await setAttempt({ outcome: 'captured', charge_id: chargeId });

    // A replay of a request whose charge was already refunded (because its
    // order couldn't be saved) must not turn into an order now
    const { count: refundedBefore } = await sb.from('qb_charge_attempts').select('id', { count: 'exact', head: true })
      .eq('charge_id', chargeId).eq('outcome', 'refunded');
    if (refundedBefore) return fail(409, 'This payment was refunded. Please start checkout again.', 'not_charged');

    if (charge.data.amount !== undefined && String(charge.data.amount) !== centsToAmount(total) && Number(charge.data.amount) !== total / 100) {
      // Only happens when an old attempt_id is replayed with a different basket
      console.error('[qb-charge] amount mismatch for', chargeId, charge.data.amount, total);
      const { data: existing } = await sb.from('orders').select('id, user_id, is_test').eq('qb_charge_id', chargeId).maybeSingle();
      if (existing && existing.user_id === userId) return res.json({ ok: true, order_id: existing.id, test: existing.is_test });
      return fail(409, 'This payment was already processed. Please refresh the page.', 'charged');
    }

    // ── Save the order ────────────────────────────────────────────────────────
    const { data: order, error: orderErr } = await sb.from('orders').insert({
      user_id: userId,
      qb_charge_id: chargeId,
      is_test: QB_IS_TEST,
      status: 'paid',
      paid: true,
      source: 'website',
      total_amount: total,
      customer_name: customerName,
      customer_email: customerEmail,
      pickup_location_name: pickupLocationName,
    }).select().single();

    if (orderErr) {
      // A retried request for a charge that already has its order
      if (orderErr.code === '23505') {
        const { data: existing } = await sb.from('orders').select('id, user_id, is_test').eq('qb_charge_id', chargeId).maybeSingle();
        if (existing && existing.user_id === userId) return res.json({ ok: true, order_id: existing.id, test: existing.is_test });
        return fail(409, 'This payment was already processed. Please refresh the page.', 'charged');
      }
      // The card was charged but the order couldn't be saved — give the money back
      console.error('[qb-charge] order insert failed, refunding', chargeId, orderErr.message);
      const refund = await refundCharge(sb, { chargeId, cents: total, requestId: `r-${attempt_id}` });
      if (refund.ok && refund.data?.status !== 'DECLINED') {
        await setAttempt({ outcome: 'refunded' });
        return fail(500, 'Something went wrong saving your order, so the charge was refunded. Please try again.', 'not_charged');
      }
      console.error('[qb-charge] REFUND FAILED — refund by hand in QuickBooks:', chargeId, qbErrorMessage(refund.data));
      return fail(500, 'Your card was charged but we couldn’t save the order. Please contact us and we’ll sort it out right away.', 'charged');
    }

    const orderItemRows = lines.map(l => ({ order_id: order.id, ...l }));
    const { error: itemsErr } = await sb.from('order_items').insert(orderItemRows);
    if (itemsErr) console.error('[qb-charge] order_items insert failed:', order.id, itemsErr.message);

    await sb.from('user_cart').delete().eq('user_id', userId);

    // Test (sandbox) orders don't touch stock, punches, referrals or emails
    if (!QB_IS_TEST) {
      const { error: stockErr } = await sb.rpc('take_order_stock', { p_order_id: order.id });
      if (stockErr) console.error('[qb-charge] stock countdown failed:', order.id, stockErr.message);
      await notifyOrderPlaced(order, orderItemRows);
      await sendOrderReceipt(order, orderItemRows);
      await applyMemberOrderPerks(sb, userId);
      if (referral) await recordReferral(sb, referral, userId, 'regular', 5);
    }

    return res.json({ ok: true, order_id: order.id, test: QB_IS_TEST });
  } catch (err) {
    console.error('[qb-charge] error', capturedChargeId ? `after charge ${capturedChargeId}:` : ':', err);
    if (capturedChargeId) {
      return fail(500, 'Your payment went through but something went wrong afterwards. Please contact us before trying again.', 'charged');
    }
    if (chargeStarted || resumingRequest) {
      await setAttempt({ outcome: 'uncertain' }).catch(() => {});
      return fail(502, 'We couldn’t confirm your payment. Tap “Check payment” to try again — you won’t be charged twice.', 'uncertain');
    }
    await setAttempt({ outcome: 'error' }).catch(() => {});
    return fail(500, err.customer || 'Something went wrong. Your card was not charged — please try again.');
  }
}
