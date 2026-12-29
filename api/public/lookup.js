import { serveGenerator } from '../../lib/generator-link.js';
import { expiryFields, isSubscriptionExpired, sendAdministrativeOrderBlock, sendSubscriptionExpired } from '../../lib/subscription-expiry.js';
import { blockForMaintenance } from '../../lib/maintenance-mode.js';
import { handlePublicReviews, handlePublicSettings } from '../../lib/public-info-handlers.js';
import { normalizeOrderNumber, displayOrderNumber } from '../../lib/order-number.js';
import { adminOrderPreview } from '../../lib/admin-order-preview.js';
import { handleCustomerLoyalty } from '../../lib/customer-loyalty.js';
import { handleStorefrontPoints } from '../../lib/salla-loyalty-badge.js';
import { storefrontConfig } from '../../lib/storefront-config.js';
import { storefrontBalance } from '../../lib/storefront-balance.js';
import { servePortalPage } from '../../lib/portal-page.js';
import { sendDeviceCheckedLookup } from '../../lib/device-binding.js';
import { requireLookupHoneypot } from '../../lib/lookup-honeypot.js';
import { issueLookupTicket } from '../../lib/lookup-ticket.js';
import { randomBytes } from 'node:crypto';
import { recoverSallaLookup, sallaLookupUnavailable } from '../../lib/salla-lookup-recovery.js';
import { lookupAddressHashes, lookupFailureGuard } from '../../lib/lookup-failure-guard.js';
import { crunchyrollNetwork, requiresNetworkProof } from '../../lib/crunchyroll-network.js';
import { isAdminHost, isOfficialHost, requestHost } from '../../lib/host-routing.js';
import { publicPortalHealth } from '../../lib/system-health.js';
import { staticErrorMessage } from '../../lib/static-error-messages.js';
import { portalLink } from '../../lib/portal-routing.js';
import { disallowedMutationOrigin } from '../../lib/request-origin.js';
import { randomUUID } from 'node:crypto';

import { lookupDiagnostics, upstreamError } from '../../lib/lookup-diagnostics.js';
const recordAuditNonBlocking = (requestId, action, details = {}) => {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return;
  void fetch(`${url}/rest/v1/audit_logs`, { method:'POST', headers:{ apikey:key, authorization:`Bearer ${key}`, 'content-type':'application/json', Prefer:'return=minimal' },
    body:JSON.stringify({actor_type:'customer',action,entity_type:'order',metadata:{request_id:requestId,...details}}), signal:AbortSignal.timeout(1200) }).catch(() => {});
};
const dbReason = (error, status) => error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'DB_TIMEOUT'
  : status === 408 || status === 504 ? 'DB_TIMEOUT'
  : status === 400 || status === 404 || error?.code === '42703' || error?.code === '42P01' ? 'DB_SCHEMA_ERROR' : 'UNCAUGHT_EXCEPTION';

const database = (path, options = {}) => {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return fetch(`${url}/rest/v1/${path}`, { ...options, signal:options.signal || AbortSignal.timeout(3800), headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(options.headers || {}) } });
};
const failureGuard=(request,order,record=false)=>lookupFailureGuard({request,db:database,orderNumber:order,record});

export default async function handler(request, response) {
  if(request.query?._route==='temporary-generator') return serveGenerator(request,response,database);
  if (!request.query?._route && request.query?.action === 'storefront_balance') {
    return storefrontBalance(request, response, database);
  }
  if (!request.query?._route && request.query?.action === 'storefront_points_config') {
    return storefrontConfig(request, response);
  }
  const requestId = randomUUID();
  const log = lookupDiagnostics(requestId);
  response.setHeader('x-request-id', requestId);
  if (disallowedMutationOrigin(request)) return response.status(403).json({ code:'ORIGIN_FORBIDDEN' });
  if (request.query?._route === 'health') {
    response.setHeader('Cache-Control', 'no-store');
    const host = requestHost(request);
    if (!isOfficialHost(host) || isAdminHost(host)) return response.status(404).json({ status:'unavailable' });
    if (request.method !== 'GET') return response.status(405).json({ status:'unavailable' });
    const health = await publicPortalHealth();
    if (!health.ok) log('supabase_lookup','HEALTH_DEGRADED');
    return response.status(health.ok ? 200 : 503).json({
      status:health.ok ? 'ok' : 'degraded', checkedAt:health.checkedAt,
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
    if (status !== 'verified') log('supabase_lookup',status);
    return response.status(status === 'verified' ? 204 : 503).end();
  }
  if (request.query?._route === 'portal-page') return servePortalPage(request, response, String(request.query?.portal || 'home'));
  if (request.query?._route === 'not-found') {
    return response.status(404).setHeader('Cache-Control', 'no-store').setHeader('Content-Type', 'text/html; charset=utf-8').send('<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>404 | أدفانسد برو</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#07152b;color:#f8fafc;font-family:Tahoma,Arial,sans-serif}.box{text-align:center;padding:32px}h1{font-size:64px;margin:0;color:#ea580c}p{color:#cbd5e1;font-size:18px}a{display:inline-block;margin-top:12px;padding:12px 20px;border-radius:12px;background:#ea580c;color:white;text-decoration:none;font-weight:700}</style><main class="box"><h1>404</h1><p>الصفحة غير موجودة.</p><a href="/">العودة إلى الاستعلام</a></main></html>');
  }
  if (request.query?._route === 'reviews') return handlePublicReviews(request, response);
  if (request.query?._route === 'storefront-points') return handleStorefrontPoints(request, response, database);
  if (['hub','claim-referral','rate-order','redeem-points'].includes(request.query?._route)) {
    if (await blockForMaintenance(request, response)) return log('supabase_lookup','PORTAL_MAINTENANCE');
    const isFirstHubLogin = request.query?._route === 'hub' && ['phone', 'customer_phone', 'order_number']
      .some(key => Object.hasOwn(request.body || {}, key));
    if (isFirstHubLogin && !await requireLookupHoneypot(request, response)) return;
    return handleCustomerLoyalty(request, response, database, request.query._route);
  }
  if (request.query?._route === 'system-settings') return handlePublicSettings(request, response);
  response.setHeader('Cache-Control', 'private, no-store');
  if (request.method !== 'POST') return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
  const order = normalizeOrderNumber(request.body?.orderNumber || request.body?.order_number || request.body?.salla_reference_id);
  if (!/^\d{1,30}$/.test(order)) return response.status(400).json({ message: 'أدخل رقم الطلب بالأرقام فقط.' });
  const unavailable = (reason, error, step='supabase_lookup') => {
    log(step, reason, error);
    return response.status(503).setHeader('Retry-After','5').json({ message: 'خدمة الاستعلام غير متاحة مؤقتًا. حاول بعد قليل.' });
  };
  const privateLookupFailure = async () => {
    await new Promise(resolve => setTimeout(resolve, 80 + Math.floor(Math.random()*80)));
    return response.status(404).json({ code:'NOT_FOUND', message:'تعذر إكمال الاستعلام. تحقق من رقم الطلب وحاول لاحقًا.' });
  };
  const lookupRateLimited = async seconds => {
    recordAuditNonBlocking(requestId,'lookup_rate_limited');
    return response.status(429).setHeader('Retry-After', String(Math.max(1, seconds))).json({ code:'RATE_LIMITED', explanation: await staticErrorMessage({ code: 'RATE_LIMITED', safeContext: { retryAfterSeconds: Math.max(1, seconds) } }), message: 'تم تفعيل الحماية المؤقتة لكثرة المحاولات.' });
  };
  if (!(process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL) || !process.env.SUPABASE_SERVICE_ROLE_KEY) return unavailable('ENV_MISSING');
  if (await adminOrderPreview(request, response, database, { or: `(order_number.eq.${order},order_number.eq.#${order})` })) return;
  if (!await requireLookupHoneypot(request, response)) return;
  if (request.query?._route === 'restock-notify') {
    const email = String(request.body?.email || '').trim().toLowerCase();
    const phoneLast4 = String(request.body?.phoneLast4 || '').trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 254 || !/^\d{4}$/.test(phoneLast4))
      return response.status(400).json({ message:'أدخل بريدًا صحيحًا وآخر 4 أرقام من جوال الطلب.' });
    try {
      const guard = await failureGuard(request, order);
      if (guard.blocked) return lookupRateLimited(guard.retry_after || 60);
      const query = new URLSearchParams({select:'id,status,payment_status',
        or:`(reference_id.eq.${order},salla_reference_id.eq.${order},salla_order_id.eq.${order},order_number.eq.${order},order_number.eq.#${order})`,limit:'1'});
      const found = await database(`orders?${query}`);
      if (!found.ok) return unavailable('RESTOCK_LOOKUP_FAILED',await upstreamError(found));
      const [row] = await found.json();
      if (!row || row.status !== 'awaiting_restock' || row.payment_status !== 'paid') {
        const failure = await failureGuard(request, order, true);
        return failure.blocked ? lookupRateLimited(failure.retry_after || 60) : response.status(404).json({message:'تعذر تأكيد الطلب والجوال. راجع بيانات فاتورة سلة.'});
      }
      const verifiedResponse = await database('rpc/verify_order_phone_last4', {method:'POST',
        body:JSON.stringify({p_order_id:row.id,p_last4:phoneLast4})});
      if (!verifiedResponse.ok) return unavailable('RESTOCK_VERIFY_FAILED',await upstreamError(verifiedResponse));
      const verification = await verifiedResponse.json();
      if (verification?.status === 'locked') return response.status(423).json({message:'تم قفل التحقق لهذا الطلب بعد ثلاث محاولات خاطئة. تواصل مع الدعم.'});
      if (verification?.status !== 'verified') return response.status(403).json({message:'الأرقام غير مطابقة. استخدم آخر 4 أرقام من جوالك المسجل في سلة.',attemptsRemaining:verification?.attempts_remaining});
      const subscribedAt = new Date().toISOString();
      const saved = await database(`orders?id=eq.${encodeURIComponent(row.id)}&status=eq.awaiting_restock`, {
        method:'PATCH',headers:{Prefer:'return=minimal'},body:JSON.stringify({reminder_email:email,reminder_subscribed_at:subscribedAt,
          reminder_consent_ip_hash:lookupAddressHashes(request)?.p_ip_hash,updated_at:subscribedAt}),
      });
      return saved.ok ? response.status(200).json({ok:true}) : response.status(502).json({message:'تعذر حفظ البريد الآن.'});
    } catch (error) { return unavailable('RESTOCK_FAILED',error); }
  }

  let found;
  try {
    if (await blockForMaintenance(request, response)) return log('supabase_lookup','PORTAL_MAINTENANCE');
    const guard = await failureGuard(request,order).catch(error => { error.lookupRateLimit = true; throw error; });
    if (guard.blocked) return lookupRateLimited(guard.retry_after || 60);
    const query = new URLSearchParams({
      select: 'id,tracking_token,reference_id,salla_reference_id,salla_order_id,service_type,portal_type,has_warranty,warranty_expires_at,salla_status,' + expiryFields,
      or: `(reference_id.eq.${order},salla_order_id.eq.${order},salla_reference_id.eq.${order},order_number.eq.${order},order_number.eq.#${order})`,
      limit: '1',
    });
    const result = await database(`orders?${query}`);
    if (!result.ok) {
      const error = await upstreamError(result);
      return unavailable(dbReason(error,result.status),error);
    }
    [found] = await result.json();
    if (!found) {
      // Never import a deleted, expired order from Salla again.
      const archived = await database('rpc/archived_order_expiry', {
        method:'POST', body:JSON.stringify({ p_number:order })
      }).catch(()=>null);
      if (archived?.ok) {
        const end = await archived.json().catch(()=>null);
        if (typeof end === 'string' && Date.parse(end) <= Date.now()) {
          return sendSubscriptionExpired(response, { archived:true, expires_at:end, status:'expired' }, database);
        }
      }
      const recovery = await recoverSallaLookup({request,log,db:database,orderNumber:order,readOrder:async () => {
        const refreshed = await database(`orders?${query}`);
        if (!refreshed.ok) throw await upstreamError(refreshed);
        return (await refreshed.json())[0];
      }});
      if (recovery.status === 'unavailable') return sallaLookupUnavailable(response);
      found = recovery.order;
    }
    if (!found) {
      recordAuditNonBlocking(requestId,'lookup_not_found');
      const failure = await failureGuard(request,order,true).catch(error => { error.lookupRateLimit = true; throw error; });
      return failure.blocked ? lookupRateLimited(failure.retry_after || 60) : privateLookupFailure();
    }
  } catch (error) {
    return unavailable(error.lookupRateLimit ? 'RATE_LIMIT_ERROR' : dbReason(error), error);
  }
  if (sendAdministrativeOrderBlock(response, found)) return;
  if (isSubscriptionExpired(found)) return sendSubscriptionExpired(response, found, database);
  const publicNumber = displayOrderNumber(found);
  const orderSummary = {
    portal_type:found.portal_type, salla_status:found.salla_status || null,
    order_number:publicNumber, product_name:found.product_name, service_type:found.service_type,
    status:found.status, starts_at:found.starts_at, expires_at:found.expires_at,
    days_remaining:found.expires_at ? Math.max(0,Math.ceil((Date.parse(found.expires_at)-Date.now())/86400000)) : null,
    has_warranty:found.has_warranty, warranty_expires_at:found.warranty_expires_at,
    portal_url:portalLink(found.portal_type || (found.service_type === 'crunchyroll' ? 'crunchyroll' : 'main'),publicNumber),
  };
  if (!found.tracking_token) {
    const generated = randomBytes(24).toString('base64url');
    const assigned = await database(`orders?id=eq.${encodeURIComponent(found.id)}&tracking_token=is.null`, {
      method:'PATCH', headers:{Prefer:'return=representation'},
      body:JSON.stringify({tracking_token:generated}),
    }).catch(error => error);
    if (!assigned?.ok) return unavailable('TRACKING_WRITE_FAILED',assigned instanceof Error ? assigned : await upstreamError(assigned),'supabase_upsert');
    const [updated] = await assigned.json().catch(() => []);
    if (updated?.tracking_token) found.tracking_token = updated.tracking_token;
    else {
      const current = await database(`orders?select=tracking_token&id=eq.${encodeURIComponent(found.id)}&limit=1`).catch(error => error);
      if (!current?.ok) return unavailable('TRACKING_READ_FAILED',current instanceof Error ? current : await upstreamError(current));
      const [row] = await current.json().catch(() => []);
      found.tracking_token = row?.tracking_token;
    }
    if (!found.tracking_token) return unavailable('TRACKING_MISSING');
  }
  // Keep every customer inside the portal they deliberately opened. A relative
  // destination prevents cross-portal handoffs while preserving the current host.
  // A lookup only confirms that a customer can continue verification. Never
  // disclose a reusable portal bearer token before the bound device proves it.
  const lookupTicket = issueLookupTicket(request, found.tracking_token,found.id);
  return sendDeviceCheckedLookup(request, response, found, {
    order:orderSummary,
    generalDetails:true,
    trackingToken: lookupTicket,
    redirectTo: `/${encodeURIComponent(lookupTicket)}`,
    verificationRequired: true,
  });
}
