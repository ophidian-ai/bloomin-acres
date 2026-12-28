import Stripe from 'stripe';
import { createClient } from '@supabase/supabase-js';
import { isClubSubscription, syncClubSubscription, sendClubWelcomeOnce } from '../_lib/club.js';
import { applyMemberOrderPerks, notifyOrderPlaced, recordReferral } from '../_lib/orders.js';

export const config = { api: { bodyParser: false } };

async function getRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();

  const secretKey         = process.env.STRIPE_SECRET_KEY;
  const webhookSecret     = process.env.STRIPE_WEBHOOK_SECRET;
  const supabaseUrl       = process.env.SUPABASE_URL;
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!secretKey || !webhookSecret || !supabaseUrl || !supabaseServiceKey) {
    return res.status(500).json({ error: 'Missing environment variables' });
  }

  const stripe = new Stripe(secretKey);
  const rawBody = await getRawBody(req);
  const sig = req.headers['stripe-signature'];

  let event;
  try {
    event = stripe.webhooks.constructEvent(rawBody, sig, webhookSecret);
  } catch (err) {
    return res.status(400).json({ error: `Webhook signature failed: ${err.message}` });
  }

  const sb = createClient(supabaseUrl, supabaseServiceKey);

  // ── Subscription lifecycle (Bread Box Club) ──────────────────────────────────
  // Covers both our own Checkout (metadata.user_id) and the Stripe Payment Link,
  // which carries no user id — those are matched to an account by email.
  if (['customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted'].includes(event.type)) {
    const sub = event.data.object;
    if (isClubSubscription(sub)) {
      try {
        // Welcome email is sent only from checkout.session.completed (below), so the
        // two near-simultaneous events for a new subscription can't both send it.
        await syncClubSubscription(sb, stripe, sub);
      } catch (err) {
        console.error('[webhook] club subscription sync failed:', err.message);
        return res.status(500).json({ error: 'Club subscription sync failed' });
      }
    }
  }

  // ── Checkout session completed ───────────────────────────────────────────────
  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    const userId = session.client_reference_id || session.metadata?.user_id;

    // Club subscription signup (our Checkout or the Payment Link)
    if (session.mode === 'subscription' && session.subscription) {
      try {
        const sub = await stripe.subscriptions.retrieve(session.subscription);
        if (isClubSubscription(sub)) {
          // Trust only metadata.user_id here (set server-side by /api/stripe/subscribe).
          // client_reference_id can be appended to a public Payment Link URL by anyone.
          const linked = await syncClubSubscription(sb, stripe, sub, {
            userIdHint: session.metadata?.user_id || null,
            email: session.customer_details?.email || null,
            name: session.customer_details?.name || null,
          });
          if (linked.userId) {
            // Referral is NOT credited here — it requires subscribe + first order.
            // It is stored as pending and credited when the first order is placed.
            const referralCode = session.metadata?.referral_code || null;
            if (referralCode) {
              await sb.from('club_members').update({ pending_referral_code: referralCode }).eq('user_id', linked.userId);
            }
            // Keep the account id on the subscription for future lifecycle events
            if (!sub.metadata?.user_id) {
              await stripe.subscriptions.update(sub.id, { metadata: { ...sub.metadata, user_id: linked.userId } });
            }
            await sendClubWelcomeOnce(stripe, sub, linked);
          }
        }
      } catch (err) {
        console.error('[webhook] club checkout sync failed:', err.message);
        return res.status(500).json({ error: 'Club checkout sync failed' });
      }
    }

    // Handle one-time box order
    if (session.mode === 'payment' && userId) {
      // Expand the product so flavor/size lines (ad-hoc Stripe products) can be
      // traced back to the real catalog product via their metadata
      const lineItems = await stripe.checkout.sessions.listLineItems(session.id, { limit: 100, expand: ['data.price.product'] });
      const lineSource = item => {
        const prod = item.price?.product;
        if (prod && typeof prod === 'object') {
          return { productId: prod.metadata?.stripe_product_id || prod.id, variation: prod.metadata?.variation_name || '' };
        }
        return { productId: prod ?? '', variation: '' };
      };

      const { data: order, error: orderErr } = await sb
        .from('orders')
        .insert({
          user_id:              userId,
          stripe_session_id:    session.id,
          status:               'paid',
          total_amount:         session.amount_total,
          customer_name:        session.customer_details?.name || null,
          customer_email:       session.customer_details?.email || null,
          pickup_location_name: session.metadata?.pickup_location || null,
        })
        .select()
        .single();

      if (!orderErr && order) {
        const orderItemRows = lineItems.data.map(item => ({
          order_id:          order.id,
          stripe_product_id: lineSource(item).productId,
          variation_name:    lineSource(item).variation || null,
          product_name:      item.description,
          quantity:          item.quantity,
          unit_amount:       item.price?.unit_amount ?? null,
        }));
        await sb.from('order_items').insert(orderItemRows);

        // Count down "item availability" (Admin → Catalogue). take_order_stock
        // runs once per order (orders.stock_counted), and cancelling the order
        // later puts the items back.
        const { error: stockErr } = await sb.rpc('take_order_stock', { p_order_id: order.id });
        if (stockErr) console.error('[webhook] stock countdown failed:', order.id, stockErr.message);

        await sb.from('user_cart').delete().eq('user_id', userId);
        await notifyOrderPlaced(order, orderItemRows);
      }

      // Punch card + pending Club referral (shared with QuickBooks checkout)
      await applyMemberOrderPerks(sb, userId);

      // Handle referral for regular purchase
      const referralCode = session.metadata?.referral_code;
      if (referralCode && session.metadata?.referral_type === 'regular') {
        await recordReferral(sb, referralCode, userId, 'regular', 5);
      }
    }
  }

  res.json({ received: true });
}
