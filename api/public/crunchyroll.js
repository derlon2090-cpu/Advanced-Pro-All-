import { randomBytes } from 'node:crypto';
import { crunchyrollCountryStatus, crunchyrollNetwork } from '../../lib/crunchyroll-network.js';
import { normalizeNetworkCountry } from '../../lib/network-country.js';
import { seatCategories, viewingDeviceId, screenCountryCode, currentStreamCategory } from '../../lib/crunchyroll-seat.js';
import { allowVerification } from '../../lib/verification-burst.js';
import { expiryFields, isSubscriptionExpired, sendAdministrativeOrderBlock, sendSubscriptionExpired } from '../../lib/subscription-expiry.js';
import { displayOrderNumber, normalizeOrderNumber } from '../../lib/order-number.js';
import { decryptSensitivePayload } from '../../lib/account-credentials.js';
import { blockForMaintenance } from '../../lib/maintenance-mode.js';
import { isCrunchyrollOrder, portalForOrder, wrongProductMessage } from '../../lib/service-product.js';
import { bindingError, inspectBinding, lookupBindingFields, sendDeviceCheckedLookup } from '../../lib/device-binding.js';
import { enforceOrderEnumeration } from '../../lib/order-enumeration.js';
import { adminOrderPreview } from '../../lib/admin-order-preview.js';
import { activeCooldown, sendCooldown } from '../../lib/security-strikes.js';
import { browserLoginBlockedResponse } from '../../lib/official-app-policy.js';
import { requireLookupHoneypot } from '../../lib/lookup-honeypot.js';
import { lookupFailureGuard } from '../../lib/lookup-failure-guard.js';
import { recoverSallaLookup, sallaLookupUnavailable } from '../../lib/salla-lookup-recovery.js';
import { issueLookupTicket } from '../../lib/lookup-ticket.js';
import { portalRoute } from '../../lib/portal-routing.js';
import { recoverActiveCrunchyrollAssignment } from '../../lib/crunchyroll-assignment-recovery.js';
import { staticErrorMessage } from '../../lib/static-error-messages.js';
import { recordOrderSessionEvent, requestSessionDetails } from '../../lib/session-log-api.js';
import { takePublicRateLimit } from '../../lib/shared-rate-limit.js';
import { pingImapAccount } from '../../lib/inventory-health.js';
import { reputationForOrder } from '../../lib/customer-reputation.js';
import { disallowedMutationOrigin } from '../../lib/request-origin.js';
import { troubleshootActionSchemas, validateActionBody } from '../../lib/action-schema.js';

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
const cleanText = (value, max = 800) => String(value || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const approvalConsentText = 'أقرّ بأنني جاهز للدخول الآن من تطبيق Crunchyroll الرسمي على الجهاز المعتمد. تبدأ مراقبة الموافقة عند الضغط وتستمر عشر دقائق.';
const safeApprovalUrl = value => {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' && !url.username && !url.password && /(^|\.)crunchyroll\.com$/i.test(url.hostname) ? url.toString() : null;
  } catch { return null; }
};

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
const accountFor = assignment => Array.isArray(assignment?.email_accounts) ? assignment.email_accounts[0] : assignment?.email_accounts;

async function verifiedSeatOrder(request, response, token, endpoint) {
  if (!token) { response.status(400).json({ message: 'رابط الطلب غير صالح.' }); return; }
  const order = await findOrderByToken(token);
  if (!order) { response.status(404).json({ message: 'لم يتم العثور على اشتراك كرانشي رول.' }); return; }
  if (sendAdministrativeOrderBlock(response, order)) return;
  if (isSubscriptionExpired(order)) { await sendSubscriptionExpired(response, order, db); return; }
  if (!isCrunchyrollOrder(order)) {
    response.status(409).json({ message: wrongProductMessage(order, 'Crunchyroll'), redirectTo: portalForOrder(order) }); return;
  }
  if (order.payment_status !== 'paid' || ['failed','suspended_security'].includes(order.status)) {
    response.status(403).json({ message: 'يلزم طلب سارٍ ومدفوع.' }); return;
  }
  if (activeCooldown(order)) { sendCooldown(response, order); return; }
  const binding = inspectBinding(request, order);
  if (!binding.ok) return bindingError(response, order, binding.code);
  if (!activeAssignment(order)?.email_account_id) {
    response.status(409).json({ code: 'ORDER_PREPARING', message: 'الحساب ما زال قيد التجهيز.' }); return;
  }
  return order;
}

async function applySeat(order, action, fields = {}) {
  const data = await db('rpc/crunchyroll_seat', { method: 'POST', body: JSON.stringify({
    p_action: action, p_order_id: order.id, p_account_id: activeAssignment(order).email_account_id,
    p_token: order.tracking_token, p_binding_hash: order.device_bind_token_hash, ...fields,
  }) });
  return data.ok ? data.json() : { code: 'SEAT_TEMPORARY_ERROR' };
}

async function consumeApproval(order, selecting, fields = {}) {
  const args = {
    p_order_id: order.id,
    p_account_id: activeAssignment(order).email_account_id,
    p_token: order.tracking_token,
    p_binding_hash: order.device_bind_token_hash,
    p_consent_text: approvalConsentText,
    p_category: selecting ? fields.p_category : null,
    p_name: selecting ? fields.p_name : null,
    p_select_device: selecting,
  };
  // Persist the original choice in the same transaction that opens the window.
  if (selecting && !order.bound_stream_device_type && order.service_type === 'crunchyroll') {
    const saved = await db('rpc/consume_crunchyroll_approval_with_device', { method:'POST',
      body:JSON.stringify({ ...args, p_choice:fields.mode === 'current' ? 'current_device' : 'other_device' }) });
    if (saved.ok) return saved.json();
    if ((await saved.json().catch(() => ({}))).code !== 'PGRST202') return { code:'SEAT_TEMPORARY_ERROR' };
  }
  const data = await db('rpc/consume_crunchyroll_approval_once', { method:'POST', body:JSON.stringify(args) });
  return data.ok ? data.json() : { code: 'SEAT_TEMPORARY_ERROR' };
}

const seatErrors = {
  SEAT_UNAVAILABLE: [403, 'المقعد غير متاح حاليًا لهذا الطلب.'],
  SEAT_SELECTION_REQUIRED: [409, 'حدّد جهاز المشاهدة لمقعدك أولًا.'],
  SEAT_ALREADY_SELECTED: [409, 'تم تأكيد جهاز المشاهدة مسبقًا. حدّث الصفحة لعرضه.'],
  ORDER_PREPARING: [409, 'الحساب ما زال قيد التجهيز.'],
  REAUTH_REQUIRED: [409, 'اضغط «تم تسجيل خروجي» لفتح نافذة الموافقة الحية.'],
  REAUTH_BUSY: [409, 'توجد نافذة موافقة مفتوحة لمقعد آخر على الحساب. حاول مجددًا بعد قليل.'],
  REAUTH_LIMIT: [429, 'تم بلوغ الحد اليومي لإعادة الدخول.'],
  MAIL_CHANGED: [409, 'وصلت رسالة أحدث. حدّث المحاولة.'],
  SCREEN_UNVERIFIED: [403, 'تعذّر التحقق من شاشة المشاهدة من الرسالة. أعد المحاولة من التطبيق الرسمي.'],
  SCREEN_SWAP_USED: [409, 'تم استهلاك فرصة نقل المقعد لهذا الطلب.'],
  SCREEN_SWAP_UNAVAILABLE: [409, 'تعذّر نقل المقعد إلى هذه الشاشة. ابدأ محاولة جديدة.'],
  SCREEN_OWNER_PROOF_INVALID: [403, 'البريد أو آخر أربعة أرقام لا تطابق بيانات الطلب.'],
  SCREEN_SWAP_RATE_LIMIT: [429, 'تم بلوغ حد التحقق من ملكية الطلب. حاول لاحقًا.'],
  APPROVAL_CONSENT_REQUIRED: [400, 'يجب تأكيد الإقرار النهائي قبل إرسال الموافقة.'],
  APPROVAL_ALREADY_CONSUMED: [409, 'تم استهلاك فرصة الموافقة (1/1) — لا يمكن إعادة الإرسال.'],
  RESET_USED: [409, 'استُخدمت فرصة إعادة فتح النافذة الوحيدة لهذا الطلب.'],
  RESET_PHONE_INVALID: [403, 'آخر 4 أرقام لا تطابق جوال الطلب.'],
  RESET_COUNTRY_UNAVAILABLE: [403, 'تعذر تأكيد دولة الاتصال. أوقف VPN وأعد المحاولة.'],
  RESET_COUNTRY_MISMATCH: [403, 'دولة الاتصال لا تطابق الدولة المعتمدة للطلب.'],
  RESET_DEVICE_REQUIRED: [409, 'اعتمد جهاز المشاهدة أولًا.'],
  RESET_DEVICE_UNVERIFIED: [409, 'انتظر أول رسالة دخول مطابقة لتثبيت اسم الجهاز ومعرّفه، ثم يمكنك استخدام التصفير عند تسجيل الخروج.'],
  RESET_NOT_READY: [409, 'لم تُفتح نافذة موافقة بعد لهذا الطلب.'],
  ACCOUNT_UNHEALTHY: [409, 'الحساب يحتاج مراجعة قبل فتح نافذة جديدة.'],
  WINDOW_MIGRATION_PENDING: [503, 'خيارات إعادة فتح النافذة غير متاحة حاليًا.'],
  WINDOW_NOT_ELIGIBLE: [409, 'لا يمكن فتح نافذة جديدة الآن. تحقق من حالة الطلب.'],
  WINDOW_EXHAUSTED: [409, 'انتهت فرص إعادة فتح النافذة. تواصل مع الدعم.'],
  WINDOW_COOLDOWN: [429, 'انتظر دقيقة بعد انتهاء النافذة قبل فتح نافذة جديدة.'],
  WINDOW_REOPEN_LOCKED: [403, 'تم استخدام تفعيل هذا الطلب مسبقًا ولا يمكن طلب موافقة أخرى.'],
  WINDOW_ALREADY_OPENED: [409, 'سبق فتح رابط الموافقة الرسمي لهذه النافذة.'],
};

function sendSeatError(response, result) {
  const [status, message] = seatErrors[result.code] || [502, 'تعذّر التحقق من مقعد المشاهدة حاليًا.'];
  return response.status(status).json({ ...result, message });
}

async function handleStartReauth(request, response, selecting) {
  if (request.method !== 'POST') return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
  const allowedStart = await (selecting ? allowed(request, 8) : allowed(request, 1, 8000));
  if (allowedStart === null) return response.status(503).json({ message: 'تعذر تشغيل حماية الطلبات مؤقتًا.' });
  if (!allowedStart) {
    return response.status(429).setHeader('Retry-After', selecting ? '60' : '8').json({ message: 'طلبات كثيرة، حاول بعد قليل.' });
  }
  const body = request.body || {};
  const order = await verifiedSeatOrder(request, response, cleanToken(body.token), selecting ? 'select-device' : 'start-reauth');
  if (!order) return;
  const network = crunchyrollNetwork(request);
  const countryError = connectionCountryError(network, order);
  if (countryError) {
    await recordOrderSessionEvent(db, request, order, 'crunchyroll_network_blocked', { reason: countryError }).catch(() => null);
    return sendSeatError(response, { code:countryError });
  }
  if (network.source === 'verified_proxy' && network.country !== network.edgeCountry) {
    await db('audit_logs', { method:'POST', body:JSON.stringify({
      store_id:order.store_id, actor_type:'system', action:'crunchyroll_verified_proxy',
      entity_type:'order', entity_id:order.id, metadata:{ country:network.country, edgeCountry:network.edgeCountry },
    }) }).catch(() => null);
  }
  const account = accountFor(activeAssignment(order));
  if (account?.is_active === false || account?.archived_at || account?.operational_status === 'quarantined' ||
      (account?.integrity_status && account.integrity_status !== 'healthy')) {
    return sendSeatError(response, { code:'ACCOUNT_UNHEALTHY' });
  }
  const expectedNumber = normalizeOrderNumber(displayOrderNumber(order) || order.order_number);
  if (selecting && (!expectedNumber || normalizeOrderNumber(body.order_number) !== expectedNumber)) {
    return response.status(409).json({ code:'ORDER_REFERENCE_CHANGED', message:'تغيّر رقم الطلب. أعد الاستعلام قبل بدء الموافقة.' });
  }
  if (body.accepted !== true || !['current','other','trusted'].includes(body.device_mode) ||
      (body.device_mode === 'trusted' && (selecting || !order.bound_stream_device_type)) ||
      (selecting && !Object.hasOwn(seatCategories, body.device_category))) {
    return response.status(400).json({ code:'APPROVAL_CONSENT_REQUIRED', message: 'اختر جهاز المشاهدة وأكّد الإقرار النهائي لهذا الطلب.' });
  }
  const verifiedSince = new Date(Date.now() - 10 * 60_000).toISOString();
  const vaultParams = new URLSearchParams({ select:'metadata', entity_type:'eq.order', entity_id:`eq.${order.id}`,
    action:'eq.crunchyroll_vault_consent', created_at:`gte.${verifiedSince}`, order:'created_at.desc', limit:'1' });
  const vaultResponse = await db(`audit_logs?${vaultParams}`).catch(() => null);
  if (!vaultResponse?.ok) return response.status(503).json({ message:'تعذر التحقق من فتح بيانات الحساب. حاول مجددًا.' });
  const [vaultProof] = await vaultResponse.json();
  if (vaultProof?.metadata?.device_binding_hash !== order.device_bind_token_hash) {
    return response.status(403).json({ code:'VAULT_VERIFICATION_REQUIRED', message:'افتح بيانات الحساب بعد مطابقة رقم الجوال وإقرار الخزنة قبل بدء الموافقة.' });
  }
  if (body.device_mode === 'current') {
    const ua = String(request.headers['user-agent'] || '');
    const expectedCategory = currentStreamCategory(ua);
    const trustedOs = String(order.locked_os_name || '');
    if (!expectedCategory || (selecting ? body.device_category : order.bound_stream_device_type) !== expectedCategory ||
        (trustedOs && currentStreamCategory(trustedOs) !== expectedCategory)) {
      return response.status(403).json({ code:'CURRENT_DEVICE_MISMATCH', message:'جهاز الدخول الحالي لا يطابق نظام الجهاز الموثّق. اختر جهازًا آخر أو راجع بيانات الطلب.' });
    }
  }
  const result = await consumeApproval(order, selecting, selecting ? {
    mode:body.device_mode, p_category:body.device_category,
    // The portal browser is not the viewing app. The first matched approval
    // supplies the permanent device name and fingerprint.
    p_name:body.device_mode === 'current'
      ? cleanText(order.locked_os_name, 100) || seatCategories[body.device_category]
      : cleanText(body.device_label, 100),
  } : {});
  if (result.code !== 'OK') return sendSeatError(response, result);
  const isPrivate = accountFor(activeAssignment(order))?.account_mode === 'private';
  const payload = { ok: true, ...result, accountMode: isPrivate ? 'private' : 'shared', unlimitedReauth: isPrivate,
    watermark: '#' + order.order_number + ' • ' + String(order.locked_device_fingerprint_hash || '').slice(0, 6).toUpperCase() };
  return response.status(selecting ? 200 : 201).json(payload);
}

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
  const ticket = issueLookupTicket(request, order.tracking_token);
  return sendDeviceCheckedLookup(request, response, order, { token: ticket, redirectTo: `/${encodeURIComponent(ticket)}` });
}

const connectionCountryError = (network, order) => {
  const status = crunchyrollCountryStatus(network, order.registered_country_code);
  return status === 'matched' ? null : status === 'unavailable' ? 'RESET_COUNTRY_UNAVAILABLE' : 'RESET_COUNTRY_MISMATCH';
};
const mailCountry = screen => Object.hasOwn(screen, 'countryCode')
  ? normalizeNetworkCountry(screen.countryCode) : screenCountryCode(screen.location);

function matchesApproval(order, payload) {
  const screen = payload.screen;
  const registered = normalizeNetworkCountry(order.registered_country_code);
  return Boolean(registered && mailCountry(screen) === registered && !screen.browserBlocked && screen.approval &&
    screen.fingerprint && screen.category === order.bound_stream_device_type &&
    (!order.bound_stream_device_fingerprint || screen.fingerprint === order.bound_stream_device_fingerprint) &&
    (safeApprovalUrl(payload.approvalUrl) || /^\d{4,8}$/.test(payload.code || '')));
}

async function approvalWindow(request, order, action, messageId) {
  try {
    const response = await db('rpc/crunchyroll_approval_window_v2', { method: 'POST', body: JSON.stringify({
      p_action: action, p_order_id: order.id, p_account_id: activeAssignment(order).email_account_id,
      p_token: order.tracking_token, p_binding_hash: order.device_bind_token_hash,
      p_country: crunchyrollNetwork(request).country, p_message_id: messageId || null,
    }) });
    const data = await response.json().catch(() => ({}));
    if (response.ok) return data;
    if (['PGRST202', '42883'].includes(data.code)) return { code: 'WINDOW_MIGRATION_PENDING' };
  } catch {}
  return { code: 'SEAT_TEMPORARY_ERROR' };
}

async function handleApprovalWindow(request, response, reopen) {
  if (request.method !== (reopen ? 'POST' : 'GET')) return response.status(405).json({ message:'الطريقة غير مسموحة.' });
  const rate = await allowed(request, reopen ? 5 : 20);
  if (rate === null) return response.status(503).json({ message:'تعذر تشغيل حماية الطلبات مؤقتًا.' });
  if (!rate) return response.status(429).setHeader('Retry-After', '60').json({ message:'حاول بعد دقيقة.' });
  const order = await verifiedSeatOrder(request, response, cleanToken(reopen ? request.body?.token : request.query?.token),
    reopen ? 'reopen-window' : 'window-status');
  if (!order) return;
  const result = await approvalWindow(request, order, reopen ? 'reopen' : 'status');
  if (result.code !== 'OK') return sendSeatError(response, result);
  if (reopen) return response.status(200).json(result);
  return response.status(200).json(result);
}
async function troubleshoot(request, response) {
  if (request.method !== 'POST') return response.status(405).json({ message:'الطريقة غير مسموحة.' });
  const invalidField=validateActionBody(request.body,troubleshootActionSchemas);
  if (invalidField) return response.status(400).json({ code:'INVALID_ACTION_BODY', message:'حقل غير معروف أو بنية غير صالحة: '+invalidField });
  const action = String(request.body?.action || '');
  if (!['missing_code','credentials','replace'].includes(action)) return response.status(400).json({ message:'نوع الفحص غير صالح.' });
  const rate = await allowed(request, action === 'replace' ? 2 : 5);
  if (rate === null) return response.status(503).json({ message:'تعذر تشغيل حماية الطلبات.' });
  if (!rate) return response.status(429).json({ message:'حاول بعد دقيقة.' });
  const order = await verifiedSeatOrder(request, response, cleanToken(request.body?.token), 'troubleshoot');
  if (!order) return;
  const accountId = activeAssignment(order).email_account_id;
  const accountResponse = await db(`email_accounts?select=id,mailbox_alias,encrypted_connection,is_active,archived_at,integrity_status,operational_status,health_checked_at,subscription_expires_at&id=eq.${encodeURIComponent(accountId)}&limit=1`);
  if (!accountResponse.ok) return response.status(503).json({ message:'تعذر فحص الحساب الآن.' });
  const [account] = await accountResponse.json();
  if (!account) return response.status(503).json({ message:'الحساب غير متاح للفحص.' });
  if (action === 'missing_code') {
    const mail = await pingImapAccount(account).catch(() => ({ ok:false }));
    if (mail.ok !== true) return response.status(200).json({ ok:false, code:'RADAR_UNAVAILABLE', message:'رادار البريد غير متصل حاليًا. أرسل التقرير للدعم.' });
    const state = await approvalWindow(request, order, 'status');
    if (state.code !== 'OK') return sendSeatError(response, state);
    if (state.status === 'expired_empty' && !state.reopenLocked && (!state.retryAt || Date.parse(state.retryAt) <= Date.now())) {
      const reopened = await approvalWindow(request, order, 'reopen');
      if (reopened.code === 'OK') return response.status(200).json({ ok:true, reopened:true, state:reopened, message:'رادار البريد متصل، وأعدنا فتح نافذة الموافقة لمدة 10 دقائق.' });
      return sendSeatError(response, reopened);
    }
    return response.status(200).json({ ok:true, reopened:false, state, message:state.status === 'waiting' ? 'رادار البريد متصل، والنافذة ما زالت مفتوحة.' : 'رادار البريد متصل. راجع حالة الموافقة المعروضة في البطاقة.' });
  }
  const unhealthy = !account.is_active || Boolean(account.archived_at) || account.integrity_status === 'rotation_required' || account.operational_status === 'quarantined';
  const [ordersResponse, claimsResponse, devicesResponse] = await Promise.all([
    db(`orders?select=id,customer_phone,customer_email,reminder_email,security_strikes,customers(name)&store_id=eq.${encodeURIComponent(order.store_id)}&limit=1000`),
    db('compensation_requests?select=order_id,status,review_mode&limit=2000'),
    db('device_access_events?select=order_id,physical_core_hash&limit=5000'),
  ]);
  if (!ordersResponse.ok || !claimsResponse.ok || !devicesResponse.ok) return response.status(503).json({ message:'تعذر فحص سجل العميل.' });
  const claims = await claimsResponse.json();
  const reputation = reputationForOrder(order.id, await ordersResponse.json(), claims, await devicesResponse.json());
  const clean = Number(order.security_strikes || 0) === 0 && !reputation.requires_manual_compensation && Boolean(order.has_warranty && order.warranty_expires_at && Date.parse(order.warranty_expires_at) > Date.now()) && !claims.some(item => item.order_id === order.id && ['submitted','approved'].includes(item.status));
  if (action === 'credentials') return response.status(200).json({ ok:true, replacementAvailable:unhealthy && clean, message:!unhealthy ? 'الحساب الأم يعمل بحسب حالة المخزون. إذا استمرت المشكلة أرسل التقرير للدعم.' : !clean ? 'الحساب يحتاج مراجعة من الدعم قبل النقل.' : 'الحساب الأم معطّل وسجل الطلب سليم. يمكنك الانتقال إلى حساب بديل الآن.' });
  if (!unhealthy || !clean) return response.status(409).json({ message:'النقل التلقائي غير متاح لهذا الطلب.' });
  const created = await db('compensation_requests', { method:'POST', headers:{ Prefer:'return=representation' }, body:JSON.stringify({ order_id:order.id, reason:'account_not_working', customer_note:'نقل تلقائي بعد فحص تعطل الحساب الأم', review_mode:'auto_approved', status:'submitted', strikes_at_request:0, cumulative_strikes:reputation.cumulative_strikes, cumulative_orders:reputation.total_orders, cumulative_compensations:reputation.cumulative_compensations, reputation_badge:reputation.badge }) });
  if (!created.ok) return response.status(503).json({ message:'تعذر تسجيل النقل الآن.' });
  const [claim] = await created.json();
  const replacement = await db('rpc/auto_replace_order_account', { method:'POST', body:JSON.stringify({ p_request_id:claim.id }) });
  if (!replacement.ok) return response.status(503).json({ message:'تم تسجيل الطلب، ويلزم مراجعة الدعم لإكمال النقل.' });
  const [decision] = await replacement.json();
  if (!decision?.approved) return response.status(200).json({ ok:false, message:'لم يتوفر حساب بديل مناسب الآن. أرسل التقرير للدعم.' });
  await recordOrderSessionEvent(db, request, order, 'troubleshooter_account_replaced', { request_id:claim.id }).catch(() => null);
  return response.status(200).json({ ok:true, replaced:true, message:'تم النقل إلى حساب بديل. حدّث البطاقة لعرض بيانات الحساب الجديد.' });
}
async function screenMailbox(order, pinnedId) {
  const accountId = activeAssignment(order).email_account_id, now = new Date().toISOString();
  const sessionParams = new URLSearchParams({ select:'started_at,expires_at,matched_approval_message_id',
    order_id:'eq.' + order.id, email_account_id:'eq.' + accountId, service_type:'eq.crunchyroll',
    expires_at:'gt.' + now, closed_at:'is.null', order:'started_at.desc', limit:'1' });
  const sessions = await db('service_reauth_sessions?' + sessionParams);
  if (!sessions.ok) return { code:'SEAT_TEMPORARY_ERROR' };
  const [session] = await sessions.json();
  if (!session) return { code:'REAUTH_REQUIRED' };
  const pinned = session.matched_approval_message_id;
  if (pinnedId && (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(pinnedId) || pinned !== pinnedId)) return { code:'MAIL_CHANGED' };
  const query = new URLSearchParams({ select:'id,received_at,encrypted_payload', email_account_id:'eq.' + accountId,
    received_at:'gte.' + session.started_at, expires_at:'gt.' + now, order:'received_at.desc,id.desc', limit:pinnedId ? '1' : '20' });
  query.append('received_at','lt.' + session.expires_at);
  if (pinnedId) query.set('id','eq.' + pinnedId);
  const recent = await db('crunchyroll_mailbox_messages?' + query);
  if (!recent.ok) return { code:'SEAT_TEMPORARY_ERROR' };
  const items = (await recent.json()).map(row => ({ row, payload:decryptSensitivePayload(row.encrypted_payload) }))
    .filter(item => item.payload?.screen?.login);
  if (pinned && !pinnedId && !items.some(item => item.row.id === pinned)) {
    const saved = await screenMailbox(order, pinned);
    if (saved.code) return saved;
    items.push(...saved.items);
  }
  return { items, pinned };
}

async function inspectScreenMessage(request, order, { row, payload }, pinned = false) {
  const screen = payload.screen;
  const approvedCountry = normalizeNetworkCountry(order.registered_country_code);
  const messageCountry = mailCountry(screen);
  if (approvedCountry && messageCountry && approvedCountry !== messageCountry) {
    const sourceRef = 'crunchyroll-geo:' + row.id;
    const previous = await db('customer_evidence_logs?' + new URLSearchParams({
      select:'id', order_id:'eq.' + order.id, source_ref:'eq.' + sourceRef, limit:'1',
    })).catch(() => null);
    if (previous?.ok && !(await previous.json()).length) {
      const evidence = await db('rpc/record_customer_evidence', { method:'POST', body:JSON.stringify({
        p_order_id:order.id, p_event_type:'CRUNCHYROLL_GEO_MISMATCH',
        p_title:'حجب رسالة موافقة من دولة مختلفة',
        p_details:'حُجبت رسالة دخول لأن دولة الرسالة لا تطابق دولة الجهاز الموثق.',
        p_device_info:{ message_id:row.id, approved_country:approvedCountry, attempted_country:messageCountry },
        p_country:messageCountry, p_is_violation:true, p_source_ref:sourceRef,
      }) }).catch(() => null);
      if (evidence?.ok) {
        await db('audit_logs', { method:'POST', body:JSON.stringify({
          store_id:order.store_id, actor_type:'system', action:'crunchyroll_approval_geo_blocked',
          entity_type:'order', entity_id:order.id, metadata:{ ...requestSessionDetails(request), message_id:row.id },
        }) }).catch(() => null);
      }
    }
    return { code:'GEO_MESSAGE_MISMATCH',
      message:'تم حجب رسالة دخول من دولة مختلفة.',
      blocked_mismatch_alert:{ eventId:row.id, reason:'country', approvedCountry, attemptedCountry:messageCountry } };
  }
  const deviceMismatch = screen.browserBlocked || (screen.category && screen.category !== order.bound_stream_device_type) ||
    (screen.fingerprint && order.bound_stream_device_fingerprint && screen.fingerprint !== order.bound_stream_device_fingerprint);
  // The seat RPC can establish the permanent binding. Send it only a verified
  // approval candidate or a device mismatch that cannot establish a binding.
  if (!deviceMismatch && !matchesApproval(order, payload)) return { code:'SCREEN_UNVERIFIED' };
  const fields = { p_message_id: row.id, p_name: screen.name || screen.clientAgent,
    p_category: screen.category, p_fingerprint: screen.fingerprint, p_browser: screen.browserBlocked };
  const checked = pinned ? { code:'OK' } : await applySeat(order, 'check', fields);
  if (['EXACT_SCREEN_MISMATCH','STREAM_DEVICE_CATEGORY_MISMATCH'].includes(checked.code)) {
    const { recorded_violation: _recorded, ...details } = checked;
    details.can_swap_screen = false;
    const message = screen.browserBlocked ? browserLoginBlockedResponse.message
      : 'تم حجب الموافقة. مقعدك مخصص لـ (' + checked.approved_screen + ') حسب اختيارك.';
    return { ...details, message,
      blocked_mismatch_alert:{ eventId:row.id, reason:screen.browserBlocked ? 'browser' : 'device',
        approvedDevice:checked.approved_screen, attemptedDevice:screen.name || null,
        matchedLocation:messageCountry && messageCountry === approvedCountry ? approvedCountry : null } };
  }
  return { ...checked, approvedCountry, messageCountry };
}

async function handleMessages(request, response) {
  if (request.method !== 'GET') return response.status(405).json({ message:'الطريقة غير مسموحة.' });
  if (request.query?.extract === '1') {
    const manualRate = await takePublicRateLimit({ db, request, scope:'crunchyroll_manual_messages',
      limit:1, windowSeconds:10, subject:String(request.query?.token || '').slice(0,128) });
    if (manualRate === null) return response.status(503).json({ message:'تعذر تشغيل حماية الطلبات مؤقتًا.' });
    if (!manualRate) return response.status(429).setHeader('Retry-After','10').json({ message:'انتظر 10 ثوانٍ قبل التحقق مجددًا.' });
  }
  const allowedRefresh = await allowed(request, 1, 4000);
  if (allowedRefresh === null) return response.status(503).json({ message:'تعذر تشغيل حماية الطلبات مؤقتًا.' });
  if (!allowedRefresh) return response.status(429).setHeader('Retry-After','4').json({ message:'طلبات كثيرة، حاول بعد قليل.' });
  const order = await verifiedSeatOrder(request, response, cleanToken(request.query?.token), 'messages');
  if (!order) return;
  const countryError = connectionCountryError(crunchyrollNetwork(request), order);
  if (countryError) return sendSeatError(response, { code:countryError });
  if (!order.bound_stream_device_type) return sendSeatError(response, { code:'SEAT_SELECTION_REQUIRED' });
  const { items, pinned, code } = await screenMailbox(order);
  if (code) return sendSeatError(response, { code });
  const matches = ({payload}) => matchesApproval(order, payload);
  const match = pinned ? items.find(item => item.row.id === pinned && matches(item)) : items.find(matches);
  const cutoff = match ? Date.parse(match.row.received_at) : -Infinity;
  const rejected = items.find(item => item.row.id !== pinned && Date.parse(item.row.received_at) >= cutoff && !matches(item));
  const warning = rejected ? await inspectScreenMessage(request, order, rejected) : null;
  const blocked = warning?.blocked_mismatch_alert;
  if (!match) {
    if (blocked) return response.status(403).json(warning);
    return response.status(200).json({ messages:[], featured:null });
  }
  const {row, payload} = match, screen = payload.screen;
  const checked = await inspectScreenMessage(request, order, match, Boolean(pinned));
  if (checked.code !== 'OK') return sendSeatError(response, checked);
  const { approvedCountry, messageCountry } = checked;
  const browserBlocked = screen.browserBlocked || !screen.approval;
  const approvalUrl = browserBlocked ? null : safeApprovalUrl(payload.approvalUrl);
  const verificationCode = !browserBlocked && /^\d{4,8}$/.test(payload.code || '') ? payload.code : null;
  const featured = approvalUrl || verificationCode ? { canOpen: Boolean(approvalUrl), code: verificationCode, receivedAt: row.received_at } : null;
  if (!await allowVerification({ db, response, order, account: accountFor(activeAssignment(order)), deliveryId: featured ? row.id : null,
    countRepeat: Boolean(featured && request.query?.extract === '1') })) return;
  if (featured) {
    const recorded = await approvalWindow(request, order, 'arrive', row.id);
    if (recorded.code !== 'OK') return sendSeatError(response, recorded);
    if (recorded.status === 'link_opened') return response.status(200).json({ messages: [], featured: null, windowStatus: 'link_opened' });
  }
  if (isSubscriptionExpired(order)) return sendSubscriptionExpired(response, order, db);
  return response.status(200).json({ messages: [{ id: row.id, receivedAt: row.received_at,
    subject: 'رسالة تسجيل دخول من Crunchyroll', deviceLabel: screen.name }], featured, seat: { ...checked.seat, deviceId:viewingDeviceId(order.id, screen.fingerprint) },
    matchedLocation:messageCountry === approvedCountry ? approvedCountry : null, blocked_mismatch_alert: blocked });
}

async function handleSameDeviceReset(request, response) {
  if (request.method !== 'POST') return response.status(405).json({ message:'الطريقة غير مسموحة.' });
  const rate = await allowed(request, 5, 30 * 60_000);
  if (rate === null) return response.status(503).json({ message:'تعذر تشغيل حماية الطلبات مؤقتًا.' });
  if (!rate) return response.status(429).setHeader('Retry-After','1800').json({ message:'محاولات كثيرة. حاول بعد 30 دقيقة.' });
  const order = await verifiedSeatOrder(request, response, cleanToken(request.body?.token), 'reset-screen');
  if (!order) return;
  const country = crunchyrollNetwork(request).country;
  const last4 = normalizeOrderNumber(request.body?.phoneLast4 || '');
  const result = await db('rpc/execute_protected_tv_reset', { method:'POST', body:JSON.stringify({
    p_order_id:order.id, p_token:order.tracking_token, p_binding_hash:order.device_bind_token_hash,
    p_last4:last4, p_detected_country:/^[A-Z]{2}$/.test(country) ? country : null,
  }) }).catch(() => null);
  if (!result?.ok) return response.status(503).json({ message:'تعذر إعادة فتح النافذة حاليًا.' });
  const payload = await result.json().catch(() => null);
  if (payload?.code !== 'OK') return sendSeatError(response, payload || { code:'SEAT_TEMPORARY_ERROR' });
  await recordOrderSessionEvent(db, request, order, 'crunchyroll_tv_self_reset').catch(() => null);
  return response.status(200).json({ ok:true, resetUsed:1, deviceCategory:payload.deviceCategory });
}

async function handleApprovalOpen(request, response) {
  if (request.method !== 'POST') return response.status(405).json({ message:'الطريقة غير مسموحة.' });
  const rate = await allowed(request, 5);
  if (rate === null) return response.status(503).json({ message:'تعذر تشغيل حماية الطلبات مؤقتًا.' });
  if (!rate) return response.status(429).json({ message:'محاولات كثيرة. حاول بعد قليل.' });
  const order = await verifiedSeatOrder(request, response, cleanToken(request.body?.token), 'open-approval');
  if (!order) return;
  if (!order.bound_stream_device_type) return sendSeatError(response, { code:'SEAT_SELECTION_REQUIRED' });
  const countryError = connectionCountryError(crunchyrollNetwork(request), order);
  if (countryError) return sendSeatError(response, { code:countryError });
  if (!request.body?.messageId) return sendSeatError(response, { code:'MAIL_CHANGED' });
  const { code, items } = await screenMailbox(order, request.body.messageId);
  if (code) return sendSeatError(response, { code });
  const { row, payload } = items[0] || {};
  if (!row || row.id !== request.body?.messageId) return sendSeatError(response, { code:'MAIL_CHANGED' });
  if (mailCountry(payload.screen) !== normalizeNetworkCountry(order.registered_country_code)) {
    return response.status(403).json({ code:'GEO_MESSAGE_MISMATCH', message:'تعذّر مطابقة دولة رسالة الموافقة مع دولة الطلب.' });
  }
  if (!matchesApproval(order, payload)) return sendSeatError(response, { code:'SCREEN_UNVERIFIED' });
  const url = safeApprovalUrl(payload.approvalUrl);
  if (!url) return response.status(409).json({ message:'لا يتوفر رابط موافقة معتمد لهذه الرسالة.' });
  const opened = await approvalWindow(request, order, 'open', row.id);
  if (opened.code !== 'OK') return sendSeatError(response, opened);
  response.setHeader('Referrer-Policy', 'no-referrer');
  return response.redirect(302, url);
}

export default async function handler(request, response) {
  if (disallowedMutationOrigin(request)) return response.status(403).json({ code:'ORIGIN_FORBIDDEN' });
  if (await blockForMaintenance(request, response)) return;
  const host = String(request.headers.host || '').split(':')[0].toLowerCase();
  if (host.endsWith('.advpro.app') && host !== 'anime.advpro.app') {
    return response.status(403).json({ code:'PORTAL_HOST_MISMATCH', message:'هذا المسار مخصص لبوابة الأنمي فقط.' });
  }
  const { url, key } = config();
  if (!url || !key || !secret()) return response.status(503).json({ message: 'خدمة بوابة كرانشي رول غير متاحة مؤقتًا.' });
  response.setHeader('Cache-Control', 'private, no-store');
  if (request.query?._route === 'window-status') return handleApprovalWindow(request, response, false);
  if (request.query?._route === 'reopen-window') return handleApprovalWindow(request, response, true);
  if (request.query?._route === 'troubleshoot') return troubleshoot(request, response);
  if (request.query?._route === 'select-device') return handleStartReauth(request, response, true);
  if (request.query?._route === 'reset-screen') return handleSameDeviceReset(request, response);
  if (request.query?._route === 'open-approval') return handleApprovalOpen(request, response);
  if (request.query?._route === 'swap-screen') return response.status(409).json({ code:'STREAM_DEVICE_PERMANENTLY_LOCKED', message:'جهاز المشاهدة المعتمد نهائي ولا يمكن تغييره.' });
  if (request.query?._route === 'messages') return handleMessages(request, response);
  if (request.query?._route === 'start-reauth') return handleStartReauth(request, response, false);
  return handleAccess(request, response);
}
