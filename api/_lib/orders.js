// What happens after a one-time order is paid, shared by the Stripe webhook
// and the QuickBooks charge endpoint so both payment paths behave the same.
// (The perks, email and referral helpers moved unchanged from api/stripe/webhook.js.)
import { Resend } from 'resend';

// The basket shape every checkout accepts: 1–50 lines, each a product id
// string, a whole quantity from 1 to 99, and an optional flavor name.
// Returns a customer message, or null when it's fine.
export function cartItemsProblem(items) {
  if (!Array.isArray(items) || !items.length) return 'No items provided';
  const bad = items.length > 50 || items.some(i => !i || typeof i.stripe_product_id !== 'string' || !i.stripe_product_id
    || !Number.isInteger(i.quantity) || i.quantity < 1 || i.quantity > 99
    || (i.variation_name != null && typeof i.variation_name !== 'string'));
  return bad ? 'Your basket has an item we couldn’t read. Please refresh and try again.' : null;
}

// Flavor/size price differences come from Admin → Catalogue
// (product_details.variations[].price_delta, in cents), never from the
// browser, which could send any number. A variation name that isn't in the
// catalogue is refused. Returns { deltas: Map('<product>|<variation>' → cents) }
// or { error } with a customer message.
export async function variationDeltas(sb, items) {
  const deltas = new Map();
  const ids = [...new Set(items.filter(i => i.variation_name).map(i => i.stripe_product_id))];
  if (!ids.length) return { deltas };
  const { data, error } = await sb.from('product_details').select('stripe_product_id, variations').in('stripe_product_id', ids);
  if (error) throw error;
  const byId = new Map((data || []).map(r => [r.stripe_product_id, Array.isArray(r.variations) ? r.variations : []]));
  for (const item of items) {
    if (!item.variation_name) continue;
    const v = (byId.get(item.stripe_product_id) || []).find(x => (x?.name || '') === item.variation_name);
    if (!v || v.available === false) return { error: 'An item in your basket is no longer offered in that flavor or size. Please remove it and add it again.' };
    deltas.set(item.stripe_product_id + '|' + item.variation_name, Math.round(Number(v.price_delta) || 0));
  }
  return { deltas };
}

// Checks a cart against "item availability" (Admin → Catalogue). Returns a
// customer message when a line asks for more than is left, otherwise null.
// Same rule as Stripe Checkout: a flavor/size count wins over the product's.
export async function stockProblem(sb, items) {
  const productIds = [...new Set(items.map(i => i.stripe_product_id))];
  const { data: rows } = await sb.from('product_details').select('stripe_product_id, variations, quantity').in('stripe_product_id', productIds);
  const variationQty = {};
  const baseQty = {};
  (rows || []).forEach(row => {
    if (row.quantity !== null && row.quantity !== undefined) baseQty[row.stripe_product_id] = row.quantity;
    (row.variations || []).forEach(v => { variationQty[row.stripe_product_id + '|' + (v.name || '')] = v.quantity; });
  });
  // Add up the basket per stock count first, so the same item split over
  // several lines can't get past the limit
  const wanted = new Map();
  for (const item of items) {
    const vKey = item.stripe_product_id + '|' + (item.variation_name || '');
    const key = variationQty[vKey] !== undefined ? 'v:' + vKey : 'p:' + item.stripe_product_id;
    const available = variationQty[vKey] !== undefined ? variationQty[vKey] : baseQty[item.stripe_product_id];
    const cur = wanted.get(key) || { qty: 0, available };
    if (!Number.isInteger(item.quantity) || item.quantity < 1) return 'Your basket has an item we couldn’t read. Please refresh and try again.';
    cur.qty += item.quantity;
    wanted.set(key, cur);
  }
  for (const { qty, available } of wanted.values()) {
    if (available !== undefined && available !== null && qty > available) {
      return available === 0
        ? 'An item in your cart is sold out. Please update your cart.'
        : 'An item exceeds available stock. Please update your cart.';
    }
  }
  return null;
}

// Punch card + pending Club referral for the account that just ordered
export async function applyMemberOrderPerks(sb, userId) {
  const { data: memberRow } = await sb
    .from('club_members')
    .select('pending_referral_code, punch_count, status')
    .eq('user_id', userId)
    .maybeSingle();

  // Punch card: increment for active club members
  if (memberRow?.status === 'active') {
    const newCount = (memberRow.punch_count || 0) + 1;
    if (newCount >= 10) {
      // Award free item and reset counter
      await sb.from('referral_rewards').insert({
        member_id: userId,
        milestone: 0,
        reward_type: 'punch_card_free_item',
        reward_value: 'Free item — earned from 10 completed orders',
      });
      await sb.from('club_members').update({ punch_count: 0 }).eq('user_id', userId);
    } else {
      await sb.from('club_members').update({ punch_count: newCount }).eq('user_id', userId);
    }
  }

  // Credit pending club referral on first order (subscribe + order = qualified)
  if (memberRow?.pending_referral_code) {
    await recordReferral(sb, memberRow.pending_referral_code, userId, 'club', 10);
    await sb.from('club_members')
      .update({ pending_referral_code: null })
      .eq('user_id', userId);
  }
}

// Best-effort: never throws, so a Resend outage can't turn a paid order into a Stripe retry loop.
export async function notifyOrderPlaced(order, orderItemRows) {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM_EMAIL;
  const to = process.env.ORDER_NOTIFICATION_EMAIL;
  if (!apiKey || !from || !to) return;

  try {
    const resend = new Resend(apiKey);
    const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
    const total = ((order.total_amount || 0) / 100).toFixed(2);
    const name = esc(order.customer_name || 'Guest');
    const itemLines = orderItemRows
      .map(i => `${i.quantity}x ${esc(i.product_name)} — $${((i.unit_amount || 0) * i.quantity / 100).toFixed(2)}`)
      .join('<br>');
    await resend.emails.send({
      from,
      to,
      subject: `New order — ${order.customer_name || 'Guest'} — $${total}`,
      html: `
        <p><strong>${name}</strong> (${esc(order.customer_email || 'no email')})</p>
        <p>${order.pickup_location_name ? `Pickup: ${esc(order.pickup_location_name)}` : ''}</p>
        <p>${itemLines}</p>
        <p><strong>Total: $${total}</strong></p>
      `,
    });
  } catch (err) {
    console.error('[orders] order notification email failed:', err.message);
  }
}

// Records a successful referral use and checks milestone thresholds
export async function recordReferral(sb, code, referredUserId, type, discountPct) {
  // Look up referrer
  const { data: codeRow } = await sb
    .from('referral_codes')
    .select('user_id')
    .eq('code', code)
    .maybeSingle();

  if (!codeRow) return;

  // Avoid duplicate referral recording for same referred user
  const { count: existing } = await sb
    .from('referral_uses')
    .select('id', { count: 'exact', head: true })
    .eq('code', code)
    .eq('referred_id', referredUserId);

  if (existing > 0) return;

  await sb.from('referral_uses').insert({
    referrer_id:  codeRow.user_id,
    referred_id:  referredUserId,
    code,
    type,
    discount_pct: discountPct,
  });

  // Check milestone thresholds (1, 3, 5) and issue rewards
  const { count: total } = await sb
    .from('referral_uses')
    .select('id', { count: 'exact', head: true })
    .eq('referrer_id', codeRow.user_id);

  const rewardMap = {
    1: { reward_type: 'bonus_discount', reward_value: '2% bonus discount for 30 days', ttlDays: 30 },
    3: { reward_type: 'free_item',      reward_value: 'Free item credit — redeemable on any order', ttlDays: 30 },
    5: { reward_type: 'promo_code',     reward_value: '10% off one order — single-use promo code', ttlDays: 30 },
  };

  for (const [m, reward] of Object.entries(rewardMap)) {
    if (total === Number(m)) {
      // Idempotency: check if reward already issued for this milestone
      const { count: alreadyIssued } = await sb
        .from('referral_rewards')
        .select('id', { count: 'exact', head: true })
        .eq('member_id', codeRow.user_id)
        .eq('milestone', Number(m));

      if (alreadyIssued === 0) {
        await sb.from('referral_rewards').insert({
          member_id:    codeRow.user_id,
          milestone:    Number(m),
          reward_type:  reward.reward_type,
          reward_value: reward.reward_value,
          expires_at:   reward.ttlDays ? new Date(Date.now() + reward.ttlDays * 86400000).toISOString() : null,
        });
      }

      // Store milestone notification
      await sb.from('site_content').upsert({
        key:   `referral-milestone-${codeRow.user_id}-${m}`,
        value: new Date().toISOString(),
      }, { onConflict: 'key' });
    }
  }
}

// Customer's confirmation for card orders taken on the site (QuickBooks).
// Stripe Checkout sends its own receipt; QuickBooks doesn't, so we do.
// Best-effort, like notifyOrderPlaced.
export async function sendOrderReceipt(order, orderItemRows) {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM_EMAIL;
  if (!apiKey || !from || !order.customer_email) return;
  try {
    const resend = new Resend(apiKey);
    const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
    const money = c => '$' + ((c || 0) / 100).toFixed(2);
    const lines = orderItemRows.map(i => `${i.quantity} × ${esc(i.product_name)} — ${money(i.unit_amount * i.quantity)}`).join('<br>');
    const first = esc(String(order.customer_name || '').split(' ')[0]);
    await resend.emails.send({
      from,
      to: order.customer_email,
      subject: `Your Bloomin’ Acres order — ${money(order.total_amount)}`,
      html: `
        <p>${first ? `Hi ${first},` : 'Hi,'}</p>
        <p>Thank you for your order! Here’s your receipt.</p>
        <p>${lines}</p>
        <p><strong>Total paid: ${money(order.total_amount)}</strong></p>
        ${order.pickup_location_name ? `<p>Pickup: ${esc(order.pickup_location_name)}</p>` : ''}
        <p>Order #${esc(String(order.id).slice(0, 8))}</p>
        <p>Bloomin’ Acres Market · <a href="https://bloominacresmarket.com">bloominacresmarket.com</a></p>
      `,
    });
  } catch (err) {
    console.error('[orders] customer receipt email failed:', err.message);
  }
}
