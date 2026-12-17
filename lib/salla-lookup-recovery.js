import { createHmac } from 'node:crypto';
import { takePublicRateLimit } from './shared-rate-limit.js';
import { getSallaAccessToken, sallaConnectionStatus } from './salla-oauth.js';

export async function recoverSallaLookup({ request, db, orderNumber, readOrder }) {
  const oauthConfigured = process.env.SALLA_CLIENT_ID && process.env.SALLA_CLIENT_SECRET;
  const staticConfigured = process.env.SALLA_ACCESS_TOKEN && process.env.SALLA_MERCHANT_ID;
  if (!process.env.SALLA_WEBHOOK_SECRET || !(oauthConfigured || staticConfigured)) {
    return { status:'disabled' };
  }
  const perClient = await takePublicRateLimit({db,request,scope:'salla_lookup_backfill',limit:3,windowSeconds:60});
  if (perClient !== true) return { status:'unavailable' };

  // A single order shares this lease across portals and source addresses.
  const keyHash = createHmac('sha256',process.env.SALLA_WEBHOOK_SECRET).update(orderNumber).digest('hex');
  try {
    const lease = await db('rpc/take_public_rate_limit', {
      method:'POST',
      body:JSON.stringify({p_scope:'salla_lookup_order',p_key_hash:keyHash,p_limit:1,p_window_seconds:30}),
    });
    if (!lease.ok || await lease.json() !== true) return { status:'unavailable' };
    const [connection, accessToken] = await Promise.all([sallaConnectionStatus(),getSallaAccessToken()]);
    const merchantId = connection.merchantId || process.env.SALLA_MERCHANT_ID;
    if (!accessToken || !merchantId) return { status:'unavailable' };
    const { syncLateSallaOrders } = await import('./salla-late-orders.js');
    const deadline = AbortSignal.timeout(4500);
    const fetcher = (url, options) => fetch(url, { ...options, signal:deadline });
    const synced = await syncLateSallaOrders({accessToken,merchantId,reference:orderNumber,fetcher});
    const recovered = await readOrder();
    if (recovered) return { order:recovered };
    return { status:synced.results[0]?.status === 'not_found' ? 'not_found' : 'unavailable' };
  } catch {
    return { status:'unavailable' };
  }
}

export function sallaLookupUnavailable(response) {
  return response.status(503).setHeader('Retry-After','30').json({
    code:'SALLA_UNAVAILABLE',
    message:'تعذر تأكيد الطلب من سلة حاليًا. أعد المحاولة بعد قليل.',
  });
}
