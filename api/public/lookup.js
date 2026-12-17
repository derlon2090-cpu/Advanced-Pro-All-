import { expiryFields, isSubscriptionExpired, sendAdministrativeOrderBlock, sendSubscriptionExpired } from '../../lib/subscription-expiry.js';
import { blockForMaintenance } from '../../lib/maintenance-mode.js';
import { handlePublicReviews, handlePublicSettings } from '../../lib/public-info-handlers.js';
import { normalizeOrderNumber } from '../../lib/order-number.js';
import { adminOrderPreview } from '../../lib/admin-order-preview.js';
import { handleCustomerLoyalty } from '../../lib/customer-loyalty.js';
import { handleStorefrontPoints } from '../../lib/salla-loyalty-badge.js';
import { servePortalPage } from '../../lib/portal-page.js';
import { lookupBindingFields, sendDeviceCheckedLookup } from '../../lib/device-binding.js';
import { requireLookupHoneypot } from '../../lib/lookup-honeypot.js';
import { issueLookupTicket } from '../../lib/lookup-ticket.js';
import { randomBytes } from 'node:crypto';
import { lookupAddressHashes, lookupFailureGuard } from '../../lib/lookup-failure-guard.js';
import { takePublicRateLimit } from '../../lib/shared-rate-limit.js';
import { crunchyrollNetwork, requiresNetworkProof } from '../../lib/crunchyroll-network.js';
import { isAdminHost, isOfficialHost, requestHost } from '../../lib/host-routing.js';
import { publicPortalHealth } from '../../lib/system-health.js';
import { explainPortalIssue, runOperationalRecovery } from '../../lib/resilience-engine.js';
import { staticErrorMessage } from '../../lib/static-error-messages.js';
import { portalRoute, portalLink } from '../../lib/portal-routing.js';
import { disallowedMutationOrigin } from '../../lib/request-origin.js';

const database = (path, options = {}) => {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return fetch(`${url}/rest/v1/${path}`, { ...options, headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(options.headers || {}) } });
};
const failureGuard=(request,order,record=false)=>lookupFailureGuard({request,db:database,orderNumber:order,record});

export default async function handler(request, response) {
  if (disallowedMutationOrigin(request)) return response.status(403).json({ code:'ORIGIN_FORBIDDEN' });
  if (request.query?._route === 'health') {
    response.setHeader('Cache-Control', 'no-store');
    const host = requestHost(request);
    if (!isOfficialHost(host) || isAdminHost(host)) return response.status(404).json({ status:'unavailable' });
    if (request.method !== 'GET') return response.status(405).json({ status:'unavailable' });
    const health = await publicPortalHealth();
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
    return response.status(status === 'verified' ? 204 : 503).end();
  }
  if (request.query?._route === 'portal-page') return servePortalPage(request, response, String(request.query?.portal || 'home'));
  if (request.query?._route === 'not-found') {
    return response.status(404).setHeader('Cache-Control', 'no-store').setHeader('Content-Type', 'text/html; charset=utf-8').send('<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>404 | أدفانسد برو</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#07152b;color:#f8fafc;font-family:Tahoma,Arial,sans-serif}.box{text-align:center;padding:32px}h1{font-size:64px;margin:0;color:#ea580c}p{color:#cbd5e1;font-size:18px}a{display:inline-block;margin-top:12px;padding:12px 20px;border-radius:12px;background:#ea580c;color:white;text-decoration:none;font-weight:700}</style><main class="box"><h1>404</h1><p>الصفحة غير موجودة.</p><a href="/">العودة إلى الاستعلام</a></main></html>');
  }
  if (request.query?._route === 'reviews') return handlePublicReviews(request, response);
  if (request.query?._route === 'storefront-points') return handleStorefrontPoints(request, response, database);
  if (['hub','claim-referral','rate-order','redeem-points'].includes(request.query?._route)) {
    if (await blockForMaintenance(request, response)) return;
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
  const unavailable = () => response.status(503).json({ message: 'خدمة الاستعلام غير متاحة مؤقتًا. حاول بعد قليل.' });
  const privateLookupFailure = async () => {
    await new Promise(resolve => setTimeout(resolve, 80 + Math.floor(Math.random()*80)));
    return response.status(404).json({ code:'NOT_FOUND', message:'تعذر إكمال الاستعلام. تحقق من رقم الطلب وحاول لاحقًا.' });
  };
  const lookupRateLimited = async seconds => response.status(429).setHeader('Retry-After', String(Math.max(1, seconds))).json({ ...explainPortalIssue('RATE_LIMITED'), explanation: await staticErrorMessage({ code: 'RATE_LIMITED', safeContext: { retryAfterSeconds: Math.max(1, seconds) } }), message: 'تم تفعيل الحماية المؤقتة لكثرة المحاولات.' });
  if (!(process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL) || !process.env.SUPABASE_SERVICE_ROLE_KEY || !process.env.DEVICE_BINDING_SECRET) return unavailable();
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
      if (!found.ok) return unavailable();
      const [row] = await found.json();
      if (!row || row.status !== 'awaiting_restock' || row.payment_status !== 'paid') {
        const failure = await failureGuard(request, order, true);
        return failure.blocked ? lookupRateLimited(failure.retry_after || 60) : response.status(404).json({message:'تعذر تأكيد الطلب والجوال. راجع بيانات فاتورة سلة.'});
      }
      const verifiedResponse = await database('rpc/verify_order_phone_last4', {method:'POST',
        body:JSON.stringify({p_order_id:row.id,p_last4:phoneLast4})});
      if (!verifiedResponse.ok) return unavailable();
      const verification = await verifiedResponse.json();
      if (verification?.status === 'locked') return response.status(423).json({message:'تم قفل التحقق لهذا الطلب بعد ثلاث محاولات خاطئة. تواصل مع الدعم.'});
      if (verification?.status !== 'verified') return response.status(403).json({message:'الأرقام غير مطابقة. استخدم آخر 4 أرقام من جوالك المسجل في سلة.',attemptsRemaining:verification?.attempts_remaining});
      const subscribedAt = new Date().toISOString();
      const saved = await database(`orders?id=eq.${encodeURIComponent(row.id)}&status=eq.awaiting_restock`, {
        method:'PATCH',headers:{Prefer:'return=minimal'},body:JSON.stringify({reminder_email:email,reminder_subscribed_at:subscribedAt,
          reminder_consent_ip_hash:lookupAddressHashes(request)?.p_ip_hash,updated_at:subscribedAt}),
      });
      return saved.ok ? response.status(200).json({ok:true}) : response.status(502).json({message:'تعذر حفظ البريد الآن.'});
    } catch { return unavailable(); }
  }

  let found;
  try {
    if (await blockForMaintenance(request, response)) return;
    const guard = await failureGuard(request,order);
    if (guard.blocked) return lookupRateLimited(guard.retry_after || 60);
    const query = new URLSearchParams({
      select: 'id,tracking_token,service_type,portal_type,has_warranty,warranty_expires_at,' + expiryFields + ',' + lookupBindingFields,
      or: `(reference_id.eq.${order},salla_reference_id.eq.${order},salla_order_id.eq.${order},order_number.eq.${order},order_number.eq.#${order})`,
      order: 'tracking_token.desc.nullslast,id.asc', limit: '1',
    });
    const result = await database(`orders?${query}`);
    if (!result.ok) return unavailable();
    [found] = await result.json();
    let recovery;
    if (!found) {
      const oauthEnabled=Boolean(process.env.SALLA_CLIENT_ID && process.env.SALLA_CLIENT_SECRET);
      const maySync=oauthEnabled ? await takePublicRateLimit({ db:database,request,scope:'salla_lookup_sync',
        limit:1,windowSeconds:60,subject:order }) : false;
      recovery = maySync === true
        ? await runOperationalRecovery({ type:'salla_order_lookup', orderNumber:order }).catch(() => ({ recovered:false, reason:'unavailable' }))
        : { recovered:false, reason:oauthEnabled ? maySync === false ? 'sync_pending' : 'unavailable' : 'not_found' };
      if (recovery.recovered) {
        const refreshedQuery = recovery.canonicalNumber && /^\d{1,30}$/.test(recovery.canonicalNumber)
          ? new URLSearchParams({ ...Object.fromEntries(query), or:`(reference_id.eq.${recovery.canonicalNumber},salla_reference_id.eq.${recovery.canonicalNumber},salla_order_id.eq.${recovery.canonicalNumber},order_number.eq.${recovery.canonicalNumber},order_number.eq.#${recovery.canonicalNumber})` })
          : query;
        const refreshed = await database(`orders?${refreshedQuery}`);
        if (!refreshed.ok) return unavailable();
        [found] = await refreshed.json();
      }
    }
    if (!found) {
      if (recovery?.reason === 'not_paid') {
        return response.status(409).setHeader('Retry-After','20').json({
          code:'PAYMENT_PENDING', message:'الطلب موجود في سلة، وجارٍ تأكيد حالة الدفع. سنعيد الفحص بعد قليل.',
        });
      }
      if (recovery?.recovered || recovery?.reason === 'sync_pending') {
        return response.status(409).setHeader('Retry-After','20').json({
          code:'ORDER_PREPARING', message:'طلبك قيد التحقق أو المزامنة مع سلة. حاول مجددًا بعد قليل.',
          explanation:await staticErrorMessage({ code:'SALLA_SYNC_PENDING' }),
        });
      }
      if (recovery?.reason === 'unavailable') {
        return response.status(503).setHeader('Retry-After','20').json({
          code:'SALLA_UNAVAILABLE', message:'تعذر التحقق المباشر من سلة حاليًا. حاول مجددًا بعد قليل.',
          explanation:await staticErrorMessage({ code:'SALLA_UNAVAILABLE' }),
        });
      }
      const failure = await failureGuard(request,order,true);
      return failure.blocked ? lookupRateLimited(failure.retry_after || 60) : privateLookupFailure();
    }
  } catch {
    return unavailable();
  }
  if (sendAdministrativeOrderBlock(response, found)) return;
  if (isSubscriptionExpired(found)) return sendSubscriptionExpired(response, found, database);
  const orderSummary = {
    order_number:found.order_number, product_name:found.product_name, service_type:found.service_type,
    status:found.status, starts_at:found.starts_at, expires_at:found.expires_at,
    days_remaining:found.expires_at ? Math.max(0,Math.ceil((Date.parse(found.expires_at)-Date.now())/86400000)) : null,
    has_warranty:found.has_warranty, warranty_expires_at:found.warranty_expires_at,
    portal_url:portalLink(found.portal_type || (found.service_type === 'crunchyroll' ? 'crunchyroll' : 'main'),found.order_number),
  };
  const route = portalRoute(found, 'main');
  if (route) return response.status(route.code === 'wrong_portal' ? 200 : 409).json({
    ...route, order:orderSummary, explanation:await staticErrorMessage({ code:route.code === 'no_portal_product' ? 'PORTAL_NONE' : 'WRONG_PORTAL' }),
  });
  await database(`orders?id=eq.${encodeURIComponent(found.id)}`, { method: 'PATCH', body: JSON.stringify({ last_lookup_ip_hash: lookupAddressHashes(request)?.p_ip_hash, updated_at: new Date().toISOString() }) }).catch(() => null);
  if (!found.tracking_token) {
    const generated = randomBytes(24).toString('base64url');
    const assigned = await database(`orders?id=eq.${encodeURIComponent(found.id)}&tracking_token=is.null`, {
      method:'PATCH', headers:{Prefer:'return=representation'},
      body:JSON.stringify({tracking_token:generated}),
    }).catch(() => null);
    if (!assigned?.ok) return unavailable();
    const [updated] = await assigned.json().catch(() => []);
    if (updated?.tracking_token) found.tracking_token = updated.tracking_token;
    else {
      const current = await database(`orders?select=tracking_token&id=eq.${encodeURIComponent(found.id)}&limit=1`).catch(() => null);
      if (!current?.ok) return unavailable();
      const [row] = await current.json().catch(() => []);
      found.tracking_token = row?.tracking_token;
    }
    if (!found.tracking_token) return unavailable();
  }
  // Keep every customer inside the portal they deliberately opened. A relative
  // destination prevents cross-portal handoffs while preserving the current host.
  // A lookup only confirms that a customer can continue verification. Never
  // disclose a reusable portal bearer token before the bound device proves it.
  const lookupTicket = issueLookupTicket(request, found.tracking_token);
  return sendDeviceCheckedLookup(request, response, found, {
    order:orderSummary,
    trackingToken: lookupTicket,
    redirectTo: `/${encodeURIComponent(lookupTicket)}`,
    verificationRequired: true,
  });
}
