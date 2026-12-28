// QuickBooks Payments helpers (server only). Files in api/_lib are not
// deployed as functions.
//
// Env:
//   QB_ENV            sandbox | production   (default sandbox)
//   QB_CLIENT_ID      Intuit app Client ID     (Vercel secret)
//   QB_CLIENT_SECRET  Intuit app Client Secret (Vercel secret)
//   QB_REDIRECT_URI   optional; must match the Intuit app exactly.
//                     Defaults to <site>/api/qb/connect
//   PAYMENTS_PROVIDER stripe | quickbooks      (default stripe)
//
// Tokens live in the qb_connection table (service role only). The access
// token lasts ~1 hour; the refresh token is replaced on refresh, so every
// refresh saves the new pair.
import crypto from 'crypto';

export const QB_ENV = (process.env.QB_ENV || 'sandbox').trim() === 'production' ? 'production' : 'sandbox';
export const QB_IS_TEST = QB_ENV !== 'production';
const API_BASE = QB_ENV === 'production' ? 'https://api.intuit.com' : 'https://sandbox.api.intuit.com';
export const QB_TOKENIZE_URL = `${API_BASE}/quickbooks/v4/payments/tokens`;
const OAUTH_TOKEN_URL = 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer';
const OAUTH_REVOKE_URL = 'https://developer.api.intuit.com/v2/oauth2/tokens/revoke';
const OAUTH_AUTHORIZE_URL = 'https://appcenter.intuit.com/connect/oauth2';
export const QB_SCOPE = 'com.intuit.quickbooks.payment';

// Sandbox payments move no money, so they're never offered on the live site:
// production needs QB_ENV=production as well as PAYMENTS_PROVIDER=quickbooks.
export const QB_SANDBOX_BLOCKED = process.env.VERCEL_ENV === 'production' && QB_IS_TEST;

export function paymentsProvider() {
  if (QB_SANDBOX_BLOCKED) return 'stripe';
  return (process.env.PAYMENTS_PROVIDER || 'stripe').trim() === 'quickbooks' ? 'quickbooks' : 'stripe';
}

export function qbConfigured() {
  return !!(process.env.QB_CLIENT_ID && process.env.QB_CLIENT_SECRET);
}

export function qbRedirectUri(origin) {
  return (process.env.QB_REDIRECT_URI || `${origin}/api/qb/connect`).trim();
}

function basicAuth() {
  return 'Basic ' + Buffer.from(`${process.env.QB_CLIENT_ID}:${process.env.QB_CLIENT_SECRET}`).toString('base64');
}

// ── OAuth "Connect QuickBooks" ────────────────────────────────────────────────
// The state carries the admin's user id, signed with the client secret, so the
// browser redirect back from Intuit can't be forged or replayed later.
export function signState(userId) {
  const payload = `${userId}.${Date.now()}.${crypto.randomBytes(8).toString('hex')}`;
  const sig = crypto.createHmac('sha256', process.env.QB_CLIENT_SECRET).update(payload).digest('base64url');
  return `${Buffer.from(payload).toString('base64url')}.${sig}`;
}

export function verifyState(state, maxAgeMs = 10 * 60 * 1000) {
  if (typeof state !== 'string' || !state.includes('.')) return null;
  const [p64, sig] = state.split('.');
  let payload;
  try { payload = Buffer.from(p64, 'base64url').toString('utf8'); } catch { return null; }
  const expected = crypto.createHmac('sha256', process.env.QB_CLIENT_SECRET).update(payload).digest('base64url');
  const a = Buffer.from(sig || ''); const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const [userId, ts] = payload.split('.');
  if (!userId || !ts || Date.now() - Number(ts) > maxAgeMs) return null;
  return { userId };
}

export function authorizeUrl(origin, userId) {
  const q = new URLSearchParams({
    client_id: process.env.QB_CLIENT_ID,
    response_type: 'code',
    scope: QB_SCOPE,
    redirect_uri: qbRedirectUri(origin),
    state: signState(userId),
  });
  return `${OAUTH_AUTHORIZE_URL}?${q}`;
}

function expiresAt(seconds) {
  return seconds ? new Date(Date.now() + Number(seconds) * 1000).toISOString() : null;
}

async function tokenRequest(params) {
  const r = await fetch(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { Authorization: basicAuth(), 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(params),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    throw Object.assign(new Error(`Intuit token request failed (${r.status}): ${j.error || 'no token'}`), { oauthError: j.error || null });
  }
  return j;
}

// Called by the OAuth callback: swap the one-time code for tokens and save them
export async function exchangeCodeAndSave(sb, { code, realmId, origin, userId }) {
  const j = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: qbRedirectUri(origin) });
  const row = {
    id: 1,
    environment: QB_ENV,
    realm_id: String(realmId),
    access_token: j.access_token,
    access_expires_at: expiresAt(j.expires_in),
    refresh_token: j.refresh_token,
    refresh_expires_at: expiresAt(j.x_refresh_token_expires_in),
    connected_by: userId,
    connected_at: new Date().toISOString(),
  };
  const { error } = await sb.from('qb_connection').upsert(row, { onConflict: 'id' });
  if (error) throw new Error('Could not save the QuickBooks connection: ' + error.message);
}

async function readConnectionRow(sb) {
  const { data } = await sb.from('qb_connection').select('*').eq('id', 1).maybeSingle();
  if (!data || data.environment !== QB_ENV) return null; // sandbox tokens never used for live, or vice versa
  return data;
}

// The saved connection, or null when there is none or it can no longer be
// refreshed (Intuit refresh tokens expire after ~100 days unused).
export async function getConnection(sb) {
  const conn = await readConnectionRow(sb);
  if (conn?.refresh_expires_at && new Date(conn.refresh_expires_at).getTime() <= Date.now()) return null;
  return conn;
}

const notConnected = () => Object.assign(new Error('QuickBooks is not connected'), { code: 'not_connected' });

// Refreshes the access token and saves the new pair. If another request
// refreshed at the same moment, the conditional update loses and we use
// whatever that request saved.
async function refreshConnection(sb, conn) {
  let j;
  try {
    j = await tokenRequest({ grant_type: 'refresh_token', refresh_token: conn.refresh_token });
  } catch (err) {
    if (err.oauthError !== 'invalid_grant') throw err;
    // Another request may have just rotated the token; otherwise the access
    // was revoked or expired in QuickBooks, so forget it (checkout falls
    // back to Stripe and Admin shows "not connected").
    const current = await readConnectionRow(sb);
    if (current && current.refresh_token !== conn.refresh_token) return current;
    await sb.from('qb_connection').delete().eq('id', 1).eq('refresh_token', conn.refresh_token);
    console.error('[qb] refresh token rejected by Intuit — connection removed; reconnect in Admin → Orders');
    throw notConnected();
  }
  const next = {
    access_token: j.access_token,
    access_expires_at: expiresAt(j.expires_in),
    refresh_token: j.refresh_token || conn.refresh_token,
    refresh_expires_at: expiresAt(j.x_refresh_token_expires_in) || conn.refresh_expires_at,
  };
  const { data } = await sb.from('qb_connection').update(next)
    .eq('id', 1).eq('refresh_token', conn.refresh_token).select('*');
  if (data && data.length) return data[0];
  return (await getConnection(sb)) || { ...conn, ...next };
}

export async function getAccessToken(sb, { forceRefresh = false } = {}) {
  let conn = await getConnection(sb);
  if (!conn) throw notConnected();
  const expiringSoon = new Date(conn.access_expires_at).getTime() - Date.now() < 120000;
  if (forceRefresh || expiringSoon) conn = await refreshConnection(sb, conn);
  return conn.access_token;
}

export async function disconnect(sb) {
  const conn = await getConnection(sb);
  if (conn) {
    // Best effort: tell Intuit to revoke, then forget the tokens either way
    await fetch(OAUTH_REVOKE_URL, {
      method: 'POST',
      headers: { Authorization: basicAuth(), 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ token: conn.refresh_token }),
    }).catch(() => null);
  }
  await sb.from('qb_connection').delete().eq('id', 1);
}

// ── Payments API ──────────────────────────────────────────────────────────────
// requestId is Intuit's idempotency key: sending the same one again returns
// the original result instead of charging twice. That makes it safe to
// re-send once when the outcome is unknown (network error, 5xx, unreadable
// reply). If it's still unknown, the result has uncertain: true — the caller
// must not tell the customer they weren't charged.
async function paymentsCall(sb, path, body, requestId) {
  const send = async token => {
    try {
      const r = await fetch(`${API_BASE}${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json', 'Request-Id': requestId },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20000),
      });
      const data = await r.json().catch(() => null);
      return { ok: r.ok, status: r.status, data: data || {}, uncertain: r.status >= 500 || (r.ok && !data) };
    } catch (err) {
      return { ok: false, status: 0, data: { message: err.message }, uncertain: true };
    }
  };
  // Only the first token lookup may throw (nothing has been sent yet). A 401
  // means Intuit rejected the token, so nothing was charged and refreshing is
  // safe. Once a send's outcome is unknown, nothing after it may throw: the
  // re-send reuses the same token.
  let token = await getAccessToken(sb);
  let res = await send(token);
  if (res.status === 401) {
    token = await getAccessToken(sb, { forceRefresh: true });
    res = await send(token);
  }
  if (res.uncertain) {
    res = await send(token);
    // After an unknown outcome, only a real answer about the charge counts:
    // a charge object with a status, or a card decline. Anything else (401,
    // 408, 429, a generic error) still leaves it unknown.
    const authoritative = !res.uncertain && (res.data?.status || (res.status === 402));
    if (!authoritative) res = { ...res, uncertain: true };
  }
  return res;
}

export const centsToAmount = cents => (cents / 100).toFixed(2);

export async function createCharge(sb, { cents, cardToken, requestId }) {
  return paymentsCall(sb, '/quickbooks/v4/payments/charges', {
    amount: centsToAmount(cents),
    currency: 'USD',
    token: cardToken,
    capture: true,
    context: { mobile: false, isEcommerce: true },
  }, requestId);
}

export async function refundCharge(sb, { chargeId, cents, requestId }) {
  return paymentsCall(sb, `/quickbooks/v4/payments/charges/${encodeURIComponent(chargeId)}/refunds`, {
    amount: centsToAmount(cents),
    description: 'Refund from Bloomin\u2019 Acres admin',
  }, requestId);
}

// A short, customer-safe reason from an Intuit error response
export function qbErrorMessage(data) {
  const e = data?.errors?.[0];
  return (e?.message || e?.moreInfo || data?.message || 'The card could not be charged').toString().slice(0, 200);
}
