import Stripe from 'stripe';
import { createClient } from '@supabase/supabase-js';
import crypto from 'crypto';
import { findUserByEmail, fillProfileNameIfMissing } from '../_lib/auth.js';
import { activePickupLocations, CLUB_ONLY_LOCATION_ERROR } from '../_lib/club.js';
import { getActiveMenu, menuProblem } from '../_lib/menu.js';
import { variationDeltas, stockProblem, cartItemsProblem } from '../_lib/orders.js';

export default async function handler(req, res) {
  const allowedOrigin = (process.env.ALLOWED_ORIGIN || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:3000')).trim();
  res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const secretKey = process.env.STRIPE_SECRET_KEY;
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!secretKey) return res.status(500).json({ error: 'STRIPE_SECRET_KEY not set' });
  if (!supabaseUrl || !supabaseServiceKey) return res.status(500).json({ error: 'Supabase not configured' });

  const { items, guest_email, guest_name } = req.body;
  const itemsBlock = cartItemsProblem(items);
  if (itemsBlock) return res.status(400).json({ error: itemsBlock });
  if (!guest_email) return res.status(400).json({ error: 'Email is required' });

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(guest_email)) {
    return res.status(400).json({ error: 'Invalid email address' });
  }

  try {
    const stripe = new Stripe(secretKey);
    const sb = createClient(supabaseUrl, supabaseServiceKey);

    // Only the current posted menu can be ordered, and only while it's open
    const menuBlock = menuProblem(await getActiveMenu(sb), items);
    if (menuBlock) return res.status(menuBlock.status).json(menuBlock.body);

    // Pickup location is required whenever any location is configured
    let pickupLocationName = null;
    const activeLocs = await activePickupLocations(sb);
    if (activeLocs.length) {
      const chosen = activeLocs.find(l => l.id === req.body.pickup_location_id);
      if (!chosen) return res.status(400).json({ error: 'Please choose a pickup location.' });
      // Guests aren't signed in, so they can't use the Club delivery stops
      if (chosen.club_only) return res.status(400).json({ error: CLUB_ONLY_LOCATION_ERROR });
      pickupLocationName = chosen.name;
    }

    // Find or create Supabase user. findUserByEmail pages through every account
    // (a single listUsers page silently caps the lookup).
    let userId;
    const existingUser = await findUserByEmail(sb, guest_email);

    if (existingUser) {
      userId = existingUser.id;
    } else {
      const tempPassword = crypto.randomBytes(24).toString('base64url');
      const { data: newUser, error: createErr } = await sb.auth.admin.createUser({
        email: guest_email.toLowerCase().trim(),
        password: tempPassword,
        email_confirm: true,
        user_metadata: { is_guest: true, created_via: 'guest_checkout' },
      });
      if (createErr) return res.status(400).json({ error: createErr.message });
      userId = newUser.user.id;
    }

    // profiles is keyed by user_id; only fills a name the account doesn't have yet
    await fillProfileNameIfMissing(sb, userId, guest_name);

    // Validate stock before proceeding (totals per item, so splitting the
    // same item over several lines can't get past the limit)
    const productIds = items.map(i => i.stripe_product_id);
    const stockBlock = await stockProblem(sb, items);
    if (stockBlock) return res.status(400).json({ error: stockBlock });

    // Fetch Stripe products to get their default price IDs
    const products = await Promise.all(
      productIds.map(id => stripe.products.retrieve(id, { expand: ['default_price'] }))
    );

    // Flavor/size prices come from the catalogue, never from the browser
    const { deltas, error: variationError } = await variationDeltas(sb, items);
    if (variationError) return res.status(400).json({ error: variationError });

    const lineItems = products.map((product, idx) => {
      const item = items[idx];
      const price = product.default_price;
      if (!price) throw new Error(`No default price for product ${product.id}`);
      const variationDelta = item.variation_name ? deltas.get(item.stripe_product_id + '|' + item.variation_name) : 0;
      if (item.variation_name) {
        return {
          price_data: {
            currency: price.currency || 'usd',
            product_data: {
              name: `${product.name} — ${item.variation_name}`,
              // The webhook reads these to save the real product and count down its stock
              metadata: { stripe_product_id: product.id, variation_name: String(item.variation_name).slice(0, 450) },
            },
            unit_amount: (price.unit_amount || 0) + variationDelta,
          },
          quantity: item.quantity,
        };
      }
      return { price: price.id, quantity: item.quantity };
    });

    const origin = req.headers.origin
      ? req.headers.origin
      : process.env.VERCEL_URL
        ? `https://${process.env.VERCEL_URL}`
        : 'http://localhost:3000';

    const metadata = { user_id: userId, is_guest: 'true' };
    if (pickupLocationName) metadata.pickup_location = pickupLocationName;

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: lineItems,
      customer_email: guest_email.toLowerCase().trim(),
      client_reference_id: userId,
      metadata,
      payment_intent_data: { receipt_email: guest_email.toLowerCase().trim() },
      success_url: `${origin}/menu.html?order=success`,
      cancel_url: `${origin}/menu.html`,
    });

    res.json({ url: session.url });
  } catch (err) {
    console.error('[guest-checkout] error:', err);
    res.status(500).json({ error: err.message });
  }
}
