import { expiryFields, isSubscriptionExpired, sendAdministrativeOrderBlock, sendSubscriptionExpired } from '../../lib/subscription-expiry.js';
import { createHmac } from 'node:crypto';
import { blockForMaintenance } from '../../lib/maintenance-mode.js';
import { handlePublicReviews, handlePublicSettings } from '../../lib/public-info-handlers.js';
import { normalizeOrderNumber } from '../../lib/order-number.js';
import { enforceOrderEnumeration } from '../../lib/order-enumeration.js';
import { adminOrderPreview } from '../../lib/admin-order-preview.js';
import { handleCustomerLoyalty } from '../../lib/customer-loyalty.js';
import { handleStorefrontPoints } from '../../lib/salla-loyalty-badge.js';
import { servePortalPage } from '../../lib/portal-page.js';
import { lookupBindingFields, sendDeviceCheckedLookup } from '../../lib/device-binding.js';
import { handleRecaptchaPreauth, requireRecaptchaOrPreauth } from '../../lib/recaptcha-preauth.js';
import { issueLookupTicket } from '../../lib/lookup-ticket.js';
import { trustedClientIp } from '../../lib/shared-rate-limit.js';
import { crunchyrollNetwork, requiresNetworkProof } from '../../lib/crunchyroll-network.js';
import { isAdminHost, isOfficialHost, requestHost } from '../../lib/host-routing.js';
import { publicPortalHealth } from '../../lib/system-health.js';
import { explainPortalIssue, runOperationalRecovery } from '../../lib/resilience-engine.js';
import { explainIssueWithDeepSeek } from '../../lib/deepseek-explainer.js';
import { portalRoute } from '../../lib/portal-routing.js';
import { disallowedMutationOrigin } from '../../lib/request-origin.js';

const database = (path, options = {}) => {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return fetch(`${url}/rest/v1/${path}`, { ...options, headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(options.headers || {}) } });
};
const ipHash = request => {
  const ip = trustedClientIp(request);
  if (!ip) return null;
  return createHmac('sha256', process.env.DEVICE_BINDING_SECRET || '').update(JSON.stringify(['lookup', ip])).digest('hex');
};

async function limitState(hash) {
  const result = await database(`public_lookup_limits?select=failed_attempts,blocked_until,updated_at&ip_hash=eq.${hash}&limit=1`);
  if (!result.ok) throw new Error('Lookup rate limit unavailable');
  const state = (await result.json())[0] || { failed_attempts: 0, blocked_until: null, updated_at: null };
  if (Date.parse(state.blocked_until) > Date.now()) return state;
  if (state.updated_at && Date.now() - new Date(state.updated_at).getTime() > 5 * 60_000) return { failed_attempts: 0, blocked_until: null, updated_at: null };
  return state;
}
async function recordFailure(hash, current) {
  const failures = Number(current.failed_attempts || 0) + 1, blockedUntil = failures >= 5 ? new Date(Date.now() + 30 * 60_000).toISOString() : null;
  await database('public_lookup_limits?on_conflict=ip_hash', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates' }, body: JSON.stringify({ ip_hash: hash, failed_attempts: failures, blocked_until: blockedUntil, updated_at: new Date().toISOString() }) });
  if (failures === 5) {
    await database('admin_notifications?on_conflict=dedupe_key', {
      method: 'POST', headers: { Prefer: 'resolution=merge-duplicates' },
      body: JSON.stringify({ dedupe_key: `lookup-lock:${hash.slice(0, 24)}:${new Date().toISOString().slice(0, 13)}`, category: 'security', severity: 'critical', title: 'حظر استعلامات مشبوهة', message: 'تم حظر مصدر لمدة 30 دقيقة بعد 5 محاولات فاشلة.', source: 'public-lookup-security', action_tab: 'security', is_read: false }),
    }).catch(() => null);
  }
  return { failures, blockedUntil };
}
async function resetFailures(hash) {
  await database(`public_lookup_limits?ip_hash=eq.${hash}`, { method: 'PATCH', body: JSON.stringify({ failed_attempts: 0, updated_at: new Date().toISOString() }) });
}
export default async function handler(request, response) {
  if (disallowedMutationOrigin(request)) return response.status(403).json({ code:'ORIGIN_FORBIDDEN' });
  if (request.query?._route === 'health') {
    response.setHeader('Cache-Control', 'no-store');
    const host = requestHost(request);
    if (!isOfficialHost(host) || isAdminHost(host)) return response.status(404).json({ status:'unavailable' });
    if (request.method !== 'GET') return response.status(405).json({ status:'unavailable' });
    const health = await publicPortalHealth();
    return response.status(health.ok ? 200 : 503).json({
      status:health.ok ? 'operational' : 'degraded', checkedAt:health.checkedAt,
      components:{ portal:health.ok ? 'operational' : 'degraded', database:health.checks.database.ok ? 'operational' : 'degraded' },
    });
  }
  if (request.query?._route === 'network-status') {
    response.setHeader('Cache-Control', 'private, no-store');
    const host = requestHost(request);
    if (!isOfficialHost(host) || isAdminHost(host)) return response.status(404).end();
    if (!['GET', 'HEAD'].includes(request.method)) return response.status(405).end();
    const network = crunchyrollNetwork(request);
    const status = network.source !== 'verified_proxy'
      ? request.headers?.['x-advpro-geo-assertion'] ? 'invalid-proof' : 'missing-proof'
      : network.risk || !network.country ? 'country-unavailable' : !network.clientIp ? 'address-unavailable' : 'verified';
    response.setHeader('X-Advpro-Network-Status', status);
    response.setHeader('X-Advpro-Network-Policy', requiresNetworkProof(request) ? 'required' : 'optional');
    return response.status(status === 'verified' ? 204 : 503).end();
  }
  if (request.query?._route === 'pre-auth') return handleRecaptchaPreauth(request, response);
  if (request.query?._route === 'portal-page') return servePortalPage(request, response, String(request.query?.portal || 'home'));
  if (request.query?._route === 'not-found') {
    return response.status(404).setHeader('Cache-Control', 'no-store').setHeader('Content-Type', 'text/html; charset=utf-8').send('<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>404 | أدفانسد برو</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#07152b;color:#f8fafc;font-family:Tahoma,Arial,sans-serif}.box{text-align:center;padding:32px}h1{font-size:64px;margin:0;color:#ea580c}p{color:#cbd5e1;font-size:18px}</style><main class="box"><h1>404</h1><p>الصفحة غير موجودة.</p></main></html>');
  }
  if (request.query?._route === 'reviews') return handlePublicReviews(request, response);
  if (request.query?._route === 'storefront-points') return handleStorefrontPoints(request, response, database);
  if (['hub','claim-referral','rate-order','redeem-points'].includes(request.query?._route)) {
    if (await blockForMaintenance(request, response)) return;
    const isFirstHubLogin = request.query?._route === 'hub' && ['phone', 'customer_phone', 'order_number']
      .some(key => Object.hasOwn(request.body || {}, key));
    if (isFirstHubLogin && !await requireRecaptchaOrPreauth(request, response)) return;
    return handleCustomerLoyalty(request, response, database, request.query._route);
  }
  if (request.query?._route === 'system-settings') return handlePublicSettings(request, response);
  response.setHeader('Cache-Control', 'private, no-store');
  if (request.method !== 'POST') return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
  const order = normalizeOrderNumber(request.body?.orderNumber || request.body?.order_number || request.body?.salla_reference_id);
  if (!/^\d{1,30}$/.test(order)) return response.status(400).json({ message: 'أدخل رقم الطلب بالأرقام فقط.' });
  const unavailable = () => response.status(503).json({ message: 'خدمة الاستعلام غير متاحة مؤقتًا. حاول بعد قليل.' });
  const privateLookupFailure = async failures => {
    await new Promise(resolve => setTimeout(resolve, Math.min(2000, 100 * 2 ** Math.min(Math.max(failures - 1, 0), 5))));
    return response.status(404).json({ code:'ORDER_NOT_FOUND', message:'تعذر إكمال الاستعلام. تحقق من بيانات الطلب وحاول لاحقًا.' });
  };
  const lookupRateLimited = async seconds => response.status(429).setHeader('Retry-After', String(Math.max(1, seconds))).json({ ...explainPortalIssue('RATE_LIMITED'), explanation: await explainIssueWithDeepSeek({ code: 'RATE_LIMITED', safeContext: { retryAfterSeconds: Math.max(1, seconds) } }), message: 'تم تفعيل الحماية المؤقتة لكثرة المحاولات.' });
  if (!(process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL) || !process.env.SUPABASE_SERVICE_ROLE_KEY || !process.env.DEVICE_BINDING_SECRET) return unavailable();
  if (await adminOrderPreview(request, response, database, { or: `(order_number.eq.${order},order_number.eq.#${order})` })) return;
  if (!await requireRecaptchaOrPreauth(request, response)) return;

  const hash = ipHash(request);
  if (!hash) return unavailable();
  let state, found;
  try {
    if (await blockForMaintenance(request, response)) return;
    state = await limitState(hash);
    if (state.blocked_until) {
      const seconds = Math.ceil((new Date(state.blocked_until) - Date.now()) / 1000);
      if (seconds > 0) {
        return lookupRateLimited(seconds);
      }
      state = { failed_attempts: 0 };
    }
    if (!await enforceOrderEnumeration({ request, response, db: database, orderNumber: order })) return;
    const query = new URLSearchParams({
      select: 'id,tracking_token,service_type,portal_type,' + expiryFields + ',' + lookupBindingFields,
      or: `(order_number.eq.${order},order_number.eq.#${order})`,
      order: 'tracking_token.desc.nullslast,id.asc', limit: '1',
    });
    const result = await database(`orders?${query}`);
    if (!result.ok) return unavailable();
    [found] = await result.json();
    let recovery;
    if (!found) {
      recovery = await runOperationalRecovery({ type:'salla_order_lookup', orderNumber:order }).catch(() => ({ recovered:false, reason:'unavailable' }));
      if (recovery.recovered) {
        const refreshedQuery = recovery.canonicalNumber && /^\d{1,30}$/.test(recovery.canonicalNumber)
          ? new URLSearchParams({ ...Object.fromEntries(query), or:`(order_number.eq.${recovery.canonicalNumber},order_number.eq.#${recovery.canonicalNumber})` })
          : query;
        const refreshed = await database(`orders?${refreshedQuery}`);
        if (!refreshed.ok) return unavailable();
        [found] = await refreshed.json();
      }
    }
    if (!found) {
      if (recovery?.recovered || ['sync_pending','not_paid'].includes(recovery?.reason)) {
        return response.status(409).setHeader('Retry-After','20').json({
          code:'ORDER_PREPARING', message:'طلبك قيد التحقق أو المزامنة مع سلة. حاول مجددًا بعد قليل.',
          explanation:await explainIssueWithDeepSeek({ code:'SALLA_SYNC_PENDING' }),
        });
      }
      if (recovery?.reason === 'unavailable') {
        return response.status(503).setHeader('Retry-After','20').json({
          code:'SALLA_UNAVAILABLE', message:'تعذر التحقق المباشر من سلة حاليًا. حاول مجددًا بعد قليل.',
          explanation:await explainIssueWithDeepSeek({ code:'SALLA_UNAVAILABLE' }),
        });
      }
      const failure = await recordFailure(hash, state);
      return failure.blockedUntil ? lookupRateLimited(Math.ceil((new Date(failure.blockedUntil) - Date.now()) / 1000)) : privateLookupFailure(failure.failures);
    }
  } catch {
    return unavailable();
  }
  if (state.failed_attempts) await resetFailures(hash).catch(() => null);
  if (sendAdministrativeOrderBlock(response, found)) return;
  if (isSubscriptionExpired(found)) return sendSubscriptionExpired(response, found, database);
  const route = portalRoute(found, 'main');
  if (route) return response.status(409).json({ ...route, explanation: await explainIssueWithDeepSeek({ code: route.code === 'no_portal_product' ? 'NO_PORTAL_PRODUCT' : 'WRONG_PORTAL' }) });
  if (found.status === 'awaiting_restock') return response.status(409).json({ code:'awaiting_restock', status:'awaiting_restock', explanation:await explainIssueWithDeepSeek({code:'AWAITING_RESTOCK'}) });
  if (!found.tracking_token) {
    return response.status(409).json({ code: 'ORDER_PREPARING', explanation: await explainIssueWithDeepSeek({ code: 'SALLA_SYNC_PENDING' }), message: 'طلبك مسجل وقيد التجهيز. حاول مجددًا بعد قليل لعرض حالة التسليم.' });
  }
  await database(`orders?id=eq.${encodeURIComponent(found.id)}`, { method: 'PATCH', body: JSON.stringify({ last_lookup_ip_hash: ipHash(request), updated_at: new Date().toISOString() }) }).catch(() => null);
  // Keep every customer inside the portal they deliberately opened. A relative
  // destination prevents cross-portal handoffs while preserving the current host.
  // A lookup only confirms that a customer can continue verification. Never
  // disclose a reusable portal bearer token before the bound device proves it.
  const lookupTicket = issueLookupTicket(request, found.tracking_token);
  return sendDeviceCheckedLookup(request, response, found, {
    trackingToken: lookupTicket,
    redirectTo: `/${encodeURIComponent(lookupTicket)}`,
    verificationRequired: true,
  });
}
