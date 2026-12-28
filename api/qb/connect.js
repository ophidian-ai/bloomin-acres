// Admin side of QuickBooks Payments.
//
// GET  ?code&state&realmId   Intuit's redirect after "Connect QuickBooks".
//                            The signed state proves which admin started it.
// POST { action }            Bearer token of an admin:
//   status                   is QuickBooks set up / connected?
//   start                    → { url } to send the admin to Intuit
//   disconnect               revoke and forget the tokens
//   refund { order_id }      refund a QuickBooks order in full and cancel it
import { setCors, serviceClient, getRequestUser, isAdmin } from '../_lib/auth.js';
import {
  QB_ENV, QB_SANDBOX_BLOCKED, paymentsProvider, qbConfigured, authorizeUrl, verifyState,
  exchangeCodeAndSave, getConnection, disconnect, refundCharge, qbErrorMessage,
} from '../_lib/qb.js';

// The site's own address as the browser sees it. Used for the OAuth
// redirect, which has to be identical when starting and when finishing.
function siteOrigin(req) {
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (host) return `${host.startsWith('localhost') ? 'http' : 'https'}://${host}`;
  return process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:3000';
}

function backToAdmin(res, origin, result) {
  res.setHeader('Cache-Control', 'no-store');
  res.writeHead(302, { Location: `${origin}/admin.html?tab=orders&qb=${result}` });
  res.end();
}

export default async function handler(req, res) {
  setCors(res, 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const sb = serviceClient();
  if (!sb) return res.status(500).json({ error: 'Server is not configured' });
  const origin = siteOrigin(req);

  // ── OAuth callback from Intuit ──────────────────────────────────────────────
  if (req.method === 'GET') {
    const { code, state, realmId, error } = req.query || {};
    if (error || !code || !realmId || !qbConfigured()) return backToAdmin(res, origin, 'error');
    const verified = verifyState(state);
    if (!verified || !(await isAdmin(sb, verified.userId))) return backToAdmin(res, origin, 'error');
    try {
      await exchangeCodeAndSave(sb, { code, realmId, origin, userId: verified.userId });
      return backToAdmin(res, origin, 'connected');
    } catch (err) {
      console.error('[qb-connect] callback failed:', err.message);
      return backToAdmin(res, origin, 'error');
    }
  }

  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const user = await getRequestUser(req, sb);
  if (!user || !(await isAdmin(sb, user.id))) return res.status(403).json({ error: 'Admins only' });

  const { action, order_id } = req.body || {};
  try {
    if (action === 'status') {
      const conn = qbConfigured() ? await getConnection(sb) : null;
      return res.json({
        provider: paymentsProvider(),
        environment: QB_ENV,
        // QuickBooks was switched on for the live site but in sandbox mode, which is refused
        sandbox_blocked: QB_SANDBOX_BLOCKED && (process.env.PAYMENTS_PROVIDER || '').trim() === 'quickbooks',
        configured: qbConfigured(),
        connected: !!conn,
        connected_at: conn?.connected_at || null,
        reconnect_by: conn?.refresh_expires_at || null,
      });
    }

    if (!qbConfigured()) return res.status(400).json({ error: 'QuickBooks keys are not set on this site yet.' });

    if (action === 'start') return res.json({ url: authorizeUrl(origin, user.id) });

    if (action === 'disconnect') {
      await disconnect(sb);
      return res.json({ ok: true });
    }

    if (action === 'refund') {
      if (!order_id) return res.status(400).json({ error: 'Missing order' });
      const { data: order } = await sb.from('orders').select('id, qb_charge_id, total_amount, refunded_at, is_test')
        .eq('id', order_id).maybeSingle();
      if (!order) return res.status(404).json({ error: 'Order not found' });
      if (!order.qb_charge_id) return res.status(400).json({ error: 'This order wasn’t paid through QuickBooks. Refund it where it was paid.' });
      if (order.refunded_at) return res.status(400).json({ error: 'This order has already been refunded.' });

      // Same Request-Id for the same order, so a double click can't refund twice
      const refund = await refundCharge(sb, { chargeId: order.qb_charge_id, cents: order.total_amount, requestId: `refund-${order.id}` });
      if (!refund.ok || refund.data?.status === 'DECLINED') {
        console.error('[qb-connect] refund failed:', order.id, refund.status, qbErrorMessage(refund.data));
        return res.status(502).json({ error: `QuickBooks didn’t accept the refund: ${qbErrorMessage(refund.data)}` });
      }
      // Cancelling puts the items back into stock (orders_stock_on_cancel)
      const { error } = await sb.from('orders')
        .update({ status: 'cancelled', refunded_at: new Date().toISOString() }).eq('id', order.id);
      if (error) {
        console.error('[qb-connect] refunded but could not update order:', order.id, error.message);
        return res.status(500).json({ error: 'The refund went through, but the order could not be marked. Please mark it Cancelled.' });
      }
      return res.json({ ok: true });
    }

    return res.status(400).json({ error: 'Unknown action' });
  } catch (err) {
    console.error('[qb-connect] error:', err.message);
    const notConnected = err.code === 'not_connected';
    return res.status(notConnected ? 400 : 500).json({ error: notConnected ? 'QuickBooks isn’t connected. Connect it first.' : 'Something went wrong talking to QuickBooks.' });
  }
}
