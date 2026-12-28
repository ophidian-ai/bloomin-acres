import { serviceClient } from './_lib/auth.js';
import { paymentsProvider, qbConfigured, getConnection, QB_ENV, QB_TOKENIZE_URL } from './_lib/qb.js';

export default async function handler(req, res) {
  const allowedOrigin = (process.env.ALLOWED_ORIGIN || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:3000')).trim();
  res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
  const cfg = {
    supabaseUrl: process.env.SUPABASE_URL || '',
    supabaseAnonKey: process.env.SUPABASE_ANON_KEY || '',
  };

  // ?payments=1 (asked by js/qb-pay.js at checkout only, so ordinary page
  // loads skip the database): which card processor takes one-time orders.
  // QuickBooks is used only once it's switched on, its keys are set and an
  // admin has connected it; otherwise checkout stays on Stripe.
  if (req.query?.payments) {
    let quickbooks = paymentsProvider() === 'quickbooks' && qbConfigured();
    if (quickbooks) {
      const sb = serviceClient();
      quickbooks = !!(sb && await getConnection(sb).catch(() => null));
    }
    cfg.payments = quickbooks
      ? { provider: 'quickbooks', environment: QB_ENV, tokenUrl: QB_TOKENIZE_URL }
      : { provider: 'stripe' };
    res.setHeader('Cache-Control', 'no-store');
  }
  res.json(cfg);
}
