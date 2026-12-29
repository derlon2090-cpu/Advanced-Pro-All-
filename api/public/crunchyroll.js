import { protectJson } from '../../lib/proof-redaction.js';
import { randomBytes } from 'node:crypto';
import { expiryFields, isSubscriptionExpired, sendAdministrativeOrderBlock, sendSubscriptionExpired } from '../../lib/subscription-expiry.js';
import { normalizeOrderNumber } from '../../lib/order-number.js';
import { blockForMaintenance } from '../../lib/maintenance-mode.js';
import { isCrunchyrollOrder, portalForOrder, wrongProductMessage } from '../../lib/service-product.js';
import { lookupBindingFields, sendDeviceCheckedLookup } from '../../lib/device-binding.js';
import { enforceOrderEnumeration } from '../../lib/order-enumeration.js';
import { adminOrderPreview } from '../../lib/admin-order-preview.js';
import { requireLookupHoneypot } from '../../lib/lookup-honeypot.js';
import { lookupFailureGuard } from '../../lib/lookup-failure-guard.js';
import { recoverSallaLookup, sallaLookupUnavailable } from '../../lib/salla-lookup-recovery.js';
import { issueLookupTicket } from '../../lib/lookup-ticket.js';
import { portalRoute } from '../../lib/portal-routing.js';
import { recoverActiveCrunchyrollAssignment } from '../../lib/crunchyroll-assignment-recovery.js';
import { staticErrorMessage } from '../../lib/static-error-messages.js';
import { takePublicRateLimit } from '../../lib/shared-rate-limit.js';
import { disallowedMutationOrigin } from '../../lib/request-origin.js';

const allowed = (request, limit, windowMs = 60_000) => takePublicRateLimit({
  db, request, scope: `crunchyroll_${String(request.query?._route || 'access').replace(/[^a-z_]/g, '_')}`,
  limit, windowSeconds: Math.ceil(windowMs / 1000),
  subject: String(request.body?.orderNumber || request.body?.order_number || request.body?.token || request.query?.token || '').slice(0, 128),
});
const config = () => ({ url: process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY });
const db = (path, options = {}) => {
  const { url, key } = config();
  return fetch(`${url}/rest/v1/${path}`, { ...options, headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(options.headers || {}) } });
};
const cleanToken = value => /^[a-zA-Z0-9_-]{16,128}$/.test(String(value || '')) ? String(value) : null;
const secret = () => process.env.DEVICE_DNA_SECRET || process.env.ENCRYPTION_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
async function findOrderByToken(token) {
  const params = new URLSearchParams({
    select: 'id,store_id,order_number,reference_id,salla_reference_id,salla_order_id,service_type,payment_status,security_strikes,has_warranty,warranty_expires_at,tracking_token,bound_stream_device_type,bound_stream_device_fingerprint,registered_country_code,account_assignments(email_account_id,released_at,status,customer_expires_at,email_accounts(account_mode,integrity_status,operational_status,is_active,archived_at)),' + expiryFields + ',' + lookupBindingFields,
    tracking_token: `eq.${token}`,
    limit: '1',
  });
  const result = await db(`orders?${params}`);
  return result.ok ? (await result.json())[0] || null : null;
}

const activeAssignment = order => (Array.isArray(order.account_assignments) ? order.account_assignments : order.account_assignments ? [order.account_assignments] : []).find(item => !item.released_at);
async function handleAccess(request, response) {
  if (request.method !== 'POST') return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
  const allowedAccess = await allowed(request, 12);
  if (allowedAccess === null) return response.status(503).json({ message: 'تعذر تشغيل حماية الطلبات مؤقتًا.' });
  if (!allowedAccess) return response.status(429).setHeader('Retry-After', '60').json({ message: 'طلبات كثيرة، حاول بعد دقيقة.' });
  const orderNumber = normalizeOrderNumber(request.body?.orderNumber || request.body?.order_number);
  if (!/^\d{1,30}$/.test(orderNumber)) return response.status(400).json({ message: 'أدخل رقم الطلب بالأرقام فقط.' });
  if (await adminOrderPreview(request, response, db, { or: `(order_number.eq.${orderNumber},order_number.eq.#${orderNumber})` })) return;
  if (!await requireLookupHoneypot(request, response)) return;
  let guard;
  try { guard=await lookupFailureGuard({request,db,orderNumber}); }
  catch { return response.status(503).json({code:'TEMP_UNAVAILABLE',message:'تعذر تشغيل حماية الاستعلام مؤقتًا.'}); }
  if (guard.blocked) return response.status(429).setHeader('Retry-After',String(guard.retry_after||60)).json({code:'RATE_LIMITED',message:'محاولات كثيرة. حاول لاحقًا.'});
  const query = new URLSearchParams({
    select: 'id,store_id,requested_account_mode,tracking_token,service_type,portal_type,account_assignments(email_account_id,released_at),' + expiryFields + ',' + lookupBindingFields,
    or: `(reference_id.eq.${orderNumber},salla_reference_id.eq.${orderNumber},salla_order_id.eq.${orderNumber},order_number.eq.${orderNumber},order_number.eq.#${orderNumber})`,
    order: 'tracking_token.desc.nullslast,id.asc',
    limit: '1',
  });
  const result = await db(`orders?${query}`);
  if (!result.ok) return response.status(502).json({ message: 'تعذر التحقق من الطلب حاليًا.' });
  let [order] = await result.json();
  if (!order) {
    const recovery = await recoverSallaLookup({request,db,orderNumber,readOrder:async () => {
      const refreshed = await db(`orders?${query}`);
      if (!refreshed.ok) throw new Error('Order lookup failed after Salla sync');
      return (await refreshed.json())[0];
    }});
    if (recovery.status === 'unavailable') return sallaLookupUnavailable(response);
    order = recovery.order;
  }
  if (!order) {
    try { guard=await lookupFailureGuard({request,db,orderNumber,record:true}); }
    catch { return response.status(503).json({code:'TEMP_UNAVAILABLE',message:'تعذر تشغيل حماية الاستعلام مؤقتًا.'}); }
    if (guard.blocked) return response.status(429).setHeader('Retry-After',String(guard.retry_after||60)).json({code:'RATE_LIMITED',message:'محاولات كثيرة. حاول لاحقًا.'});
    await new Promise(resolve=>setTimeout(resolve,80+Math.floor(Math.random()*80)));
    return response.status(404).json({code:'NOT_FOUND',message:'تعذر إكمال الاستعلام. تحقق من رقم الطلب وحاول لاحقًا.'});
  }
  if (sendAdministrativeOrderBlock(response, order)) return;
  if (isSubscriptionExpired(order)) return sendSubscriptionExpired(response, order, db);
  const route = portalRoute(order, 'crunchyroll');
  if (route) return response.status(409).json({ ...route, explanation: await staticErrorMessage({ code: route.code === 'no_portal_product' ? 'NO_PORTAL_PRODUCT' : 'WRONG_PORTAL' }) });
  if (!isCrunchyrollOrder(order)) return response.status(409).json({ message: wrongProductMessage(order, 'Crunchyroll'), redirectTo: portalForOrder(order) });
  if (String(order.payment_status).toLowerCase() !== 'paid') return response.status(403).json({ message: 'الطلب غير مدفوع أو لم يكتمل بعد.' });
  if (order.status === 'suspended_security') return response.status(403).json({ message: 'الوصول موقوف للمراجعة الأمنية. تواصل مع الدعم.' });
  if (!order.tracking_token && ['awaiting_restock','received','pending_assignment','active','delivered'].includes(order.status)) {
    const path = 'orders?id=eq.' + encodeURIComponent(order.id) +
      '&payment_status=eq.paid&status=eq.' + order.status;
    const issued = await db(path + '&tracking_token=is.null', {
      method:'PATCH', headers:{Prefer:'return=representation'}, body:JSON.stringify({tracking_token:randomBytes(24).toString('hex')}),
    });
    if (issued.ok) {
      order.tracking_token = (await issued.json())[0]?.tracking_token;
      if (!order.tracking_token) {
        const current = await db(path + '&select=tracking_token');
        if (current.ok) order.tracking_token = (await current.json())[0]?.tracking_token;
      }
    }
  }
  if (!order.tracking_token) return response.status(409).json({code:'ORDER_PREPARING',message:'تعذر فتح تفاصيل الطلب الآن. حاول مجددًا.'});
  if (['active','delivered'].includes(order.status) && !activeAssignment(order)?.email_account_id) {
    const settings = await db('system_settings?select=auto_assignment_paused&singleton=eq.true&limit=1').catch(() => null);
    const configuration = settings?.ok && (await settings.json())[0];
    if (configuration && !configuration.auto_assignment_paused) {
      const allocation = await db('rpc/allocate_best_slot', {method:'POST',body:JSON.stringify({p_order_id:order.id})}).catch(() => null);
      const result = allocation?.ok && await allocation.json();
      if (result && !result.assigned && !result.email_account_id) await recoverActiveCrunchyrollAssignment(db, order);
    }
  }
  const ticket = issueLookupTicket(request, order.tracking_token,order.id);
  return sendDeviceCheckedLookup(request, response, order, { token: ticket, redirectTo: `/${encodeURIComponent(ticket)}` });
}

export default async function handler(request, response) {
  protectJson(response);
  // Only authenticated vault-reveal in track records vault_opened_at. A lookup is not an opening.
  if (disallowedMutationOrigin(request)) return response.status(403).json({ code:'ORIGIN_FORBIDDEN' });
  if (await blockForMaintenance(request, response)) return;
  const host = String(request.headers.host || '').split(':')[0].toLowerCase();
  if (host.endsWith('.advpro.app') && host !== 'anime.advpro.app') {
    return response.status(403).json({ code:'PORTAL_HOST_MISMATCH', message:'هذا المسار مخصص لبوابة الأنمي فقط.' });
  }
  const { url, key } = config();
  if (!url || !key || !secret()) return response.status(503).json({ message: 'خدمة بوابة كرانشي رول غير متاحة مؤقتًا.' });
  response.setHeader('Cache-Control', 'private, no-store');
  if (['reset-screen','troubleshoot','swap-screen'].includes(request.query?._route)) {
    const token=cleanToken(request.query.token||request.body?.token);
    const order=token && await findOrderByToken(token);
    if (order && sendAdministrativeOrderBlock(response,order)) return;
    if (order && isSubscriptionExpired(order)) return sendSubscriptionExpired(response,order,db);
    return response.status(410).json({code:'OTP_ONLY',message:'استلم كود الدخول من الخزنة.'});
  }
  return handleAccess(request, response);
}
