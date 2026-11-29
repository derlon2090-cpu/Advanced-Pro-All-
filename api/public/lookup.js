import { expiryFields, isSubscriptionExpired, sendAdministrativeOrderBlock, sendSubscriptionExpired } from '../../lib/subscription-expiry.js';
import { createHmac } from 'node:crypto';
import { blockForMaintenance } from '../../lib/maintenance-mode.js';
import { handlePublicReviews, handlePublicSettings } from '../../lib/public-info-handlers.js';
import { normalizeOrderNumber } from '../../lib/order-number.js';
import { portalForOrder } from '../../lib/service-product.js';
import { issueReferralCoupon } from '../../lib/salla-referral-coupons.js';
import { enforceOrderEnumeration } from '../../lib/order-enumeration.js';
import { adminOrderPreview } from '../../lib/admin-order-preview.js';
import { handleCustomerLoyalty } from '../../lib/customer-loyalty.js';
import { handleStorefrontPoints } from '../../lib/salla-loyalty-badge.js';
import { servePortalPage } from '../../lib/portal-page.js';
import { lookupBindingFields, sendDeviceCheckedLookup } from '../../lib/device-binding.js';

const ip = request => String(request.headers['x-forwarded-for'] || request.headers['x-real-ip'] || 'unknown').split(',')[0].trim().slice(0, 128);
const database = (path, options = {}) => {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return fetch(`${url}/rest/v1/${path}`, { ...options, headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(options.headers || {}) } });
};
const ipHash = request => createHmac('sha256', process.env.DEVICE_DNA_SECRET || process.env.ENCRYPTION_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY).update(ip(request)).digest('hex');

async function limitState(hash) {
  const result = await database(`public_lookup_limits?select=failed_attempts,blocked_until&ip_hash=eq.${hash}&limit=1`);
  if (!result.ok) return { failed_attempts: 0, blocked_until: null };
  return (await result.json())[0] || { failed_attempts: 0, blocked_until: null };
}
async function recordFailure(hash, current) {
  const failures = Number(current.failed_attempts || 0) + 1, blockedUntil = failures >= 6 ? new Date(Date.now() + 15 * 60_000).toISOString() : null;
  await database('public_lookup_limits?on_conflict=ip_hash', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates' }, body: JSON.stringify({ ip_hash: hash, failed_attempts: failures, blocked_until: blockedUntil, updated_at: new Date().toISOString() }) });
  return { failures, blockedUntil };
}
async function resetFailures(hash) {
  await database(`public_lookup_limits?ip_hash=eq.${hash}`, { method: 'PATCH', body: JSON.stringify({ failed_attempts: 0, updated_at: new Date().toISOString() }) });
}
export default async function handler(request, response) {
  if (request.query?._route === 'portal-page') return servePortalPage(request, response, String(request.query?.portal || 'home'));
  if (request.query?._route === 'not-found') {
    return response.status(404).setHeader('Cache-Control', 'no-store').setHeader('Content-Type', 'text/html; charset=utf-8').send('<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>404 | أدفانسد برو</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#07152b;color:#f8fafc;font-family:Tahoma,Arial,sans-serif}.box{text-align:center;padding:32px}h1{font-size:64px;margin:0;color:#ea580c}p{color:#cbd5e1;font-size:18px}</style><main class="box"><h1>404</h1><p>الصفحة غير موجودة.</p></main></html>');
  }
  if (request.query?._route === 'reviews') return handlePublicReviews(request, response);
  if (request.query?._route === 'storefront-points') return handleStorefrontPoints(request, response, database);
  if (['hub','rate-order','redeem-points'].includes(request.query?._route)) {
    if (await blockForMaintenance(request, response)) return;
    return handleCustomerLoyalty(request, response, database, request.query._route);
  }
  if (request.query?._route === 'system-settings') return handlePublicSettings(request, response);
  response.setHeader('Cache-Control', 'private, no-store');
  if (request.method !== 'POST') return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
  const order = normalizeOrderNumber(request.body?.orderNumber || request.body?.order_number || request.body?.salla_reference_id);
  if (!/^\d{1,30}$/.test(order)) return response.status(400).json({ message: 'أدخل رقم الطلب بالأرقام فقط.' });
  const unavailable = () => response.status(503).json({ message: 'خدمة الاستعلام غير متاحة مؤقتًا. حاول بعد قليل.' });
  if (!(process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL) || !process.env.SUPABASE_SERVICE_ROLE_KEY) return unavailable();
  if (await adminOrderPreview(request, response, database, { or: `(order_number.eq.${order},order_number.eq.#${order})` })) return;

  const hash = ipHash(request);
  let state, found;
  try {
    if (await blockForMaintenance(request, response)) return;
    state = await limitState(hash);
    if (state.blocked_until) {
      const seconds = Math.ceil((new Date(state.blocked_until) - Date.now()) / 1000);
      if (seconds > 0) {
        return response.status(429).setHeader('Retry-After', String(seconds)).json({ message: 'تم إيقاف الاستعلام مؤقتًا بعد محاولات غير صحيحة متتالية. حاول بعد قليل.' });
      }
      state = { failed_attempts: 0 };
    }
    if (!await enforceOrderEnumeration({ request, response, db: database, orderNumber: order })) return;
    const query = new URLSearchParams({
      select: 'id,tracking_token,service_type,' + expiryFields + ',' + lookupBindingFields,
      or: `(order_number.eq.${order},order_number.eq.#${order})`,
      order: 'tracking_token.desc.nullslast,id.asc', limit: '1',
    });
    const result = await database(`orders?${query}`);
    if (!result.ok) return unavailable();
    [found] = await result.json();
    if (!found) {
      const failure = await recordFailure(hash, state);
      return response.status(404).json({
        message: failure.blockedUntil
          ? 'رقم الطلب غير مسجل في البوابة. تم إيقاف الاستعلام مؤقتًا لكثرة المحاولات غير الصحيحة.'
          : 'رقم الطلب غير مسجل في البوابة. تأكد من الرقم الموجود في فاتورتك وحاول مجددًا.',
        attemptsRemaining: Math.max(0, 6 - failure.failures),
      });
    }
  } catch {
    return unavailable();
  }
  if (state.failed_attempts) await resetFailures(hash).catch(() => null);
  if (sendAdministrativeOrderBlock(response, found)) return;
  if (isSubscriptionExpired(found)) return sendSubscriptionExpired(response, found, database);
  if (!found.tracking_token) {
    return response.status(409).json({ code: 'ORDER_PREPARING', message: 'طلبك مسجل وقيد التجهيز. حاول مجددًا بعد قليل لعرض حالة التسليم.' });
  }
  await database(`orders?id=eq.${encodeURIComponent(found.id)}`, { method: 'PATCH', body: JSON.stringify({ last_lookup_ip_hash: hash, updated_at: new Date().toISOString() }) }).catch(() => null);
  const referralCode=/^[A-Z0-9]{8,32}$/i.test(String(request.body?.referralCode||''))?String(request.body.referralCode).toUpperCase():null;
  if(referralCode&&found.id){
    const reward=await database('rpc/reward_order_referral_secure',{method:'POST',body:JSON.stringify({p_referral_code:referralCode,p_referred_order_id:found.id,p_claim_ip_hash:hash})}).catch(()=>null);
    const [result]=reward?.ok?await reward.json():[];
    if(result?.rewarded&&result?.milestone_due)await issueReferralCoupon({referrerOrderId:result.referrer_order_id,milestone:Number(result.milestone_due)}).catch(()=>null);
  }
  return sendDeviceCheckedLookup(request, response, found, { trackingToken: found.tracking_token, redirectTo: portalForOrder(found, found.tracking_token) });
}
