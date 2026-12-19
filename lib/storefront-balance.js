import { normalizeLoyaltyPhone, normalizeLoyaltyOrder } from './loyalty-login-input.js';
import { takePublicRateLimit } from './shared-rate-limit.js';
import { loyaltyRpc } from './customer-loyalty.js';
import { getSallaAccessToken } from './salla-oauth.js';

// Orders from before the integration may exist only at Salla.
async function verifyRemoteOrder(id, customerId, phone) {
  const token = await getSallaAccessToken();
  if (!token) return false;
  const res = await fetch('https://api.salla.dev/admin/v2/orders/' + id + '?format=light', {
    headers:{ authorization:'Bearer ' + token, accept:'application/json' },
    signal:AbortSignal.timeout(3500),
  });
  if (!res.ok) return false;
  const {data} = await res.json();
  return String(data?.id) === id && String(data?.customer?.id) === customerId
    && normalizeLoyaltyPhone(data.customer.mobile) === phone;
}

export async function storefrontBalance(request, response, db, verify = verifyRemoteOrder) {
  const deny = status => response.status(status).json({ points: null });
  response.setHeader('Cache-Control', 'private, no-store');
  response.setHeader('Vary', 'Origin');
  if (request.headers.origin !== 'https://advanced-pro.com') return deny(403);
  response.setHeader('Access-Control-Allow-Origin', request.headers.origin);
  response.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (request.method === 'OPTIONS') return response.status(204).end();
  if (request.method !== 'POST') return deny(405);
  if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'])) return deny(415);
  const {customerId, mobile, orders} = request.body || {};
  const phone = normalizeLoyaltyPhone(mobile);
  if (!phone || typeof customerId !== 'string' || !/^[1-9]\d{0,19}$/.test(customerId)
    || !Array.isArray(orders) || !orders.length || orders.length > 5) return deny(400);
  const numbers = orders.map(normalizeLoyaltyOrder);
  if (numbers.includes(null)) return deny(400);
  try {
    const allowed = await takePublicRateLimit({ db, request, scope:'storefront_balance', limit:30, windowSeconds:300 });
    if (!allowed) return deny(allowed === false ? 429 : 503);
    const list = numbers.join(',');
    const match = await db('orders?select=id,customers!inner(salla_customer_id)&loyalty_phone=eq.' + phone
      + '&customers.salla_customer_id=eq.' + customerId
      + '&or=(salla_order_id.in.(' + list + '),order_number.in.(' + list + '))&limit=1');
    if (!match.ok) return deny(503);
    if (!(await match.json()).length && !await verify(numbers[0], customerId, phone)) return deny(403);
    const points = await loyaltyRpc(db, 'balance', {p_phone:phone});
    return Number.isSafeInteger(points) ? response.status(200).json({points}) : deny(503);
  } catch {
    return deny(503);
  }
}
