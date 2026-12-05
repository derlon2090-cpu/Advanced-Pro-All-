import { sameCrunchyrollScreenName, seatCategories } from '../../lib/crunchyroll-seat.js';
import { allowVerification } from '../../lib/verification-burst.js';
import { expiryFields, isSubscriptionExpired, sendAdministrativeOrderBlock, sendSubscriptionExpired } from '../../lib/subscription-expiry.js';
import { normalizeOrderNumber } from '../../lib/order-number.js';
import { decryptSensitivePayload } from '../../lib/account-credentials.js';
import { blockForMaintenance } from '../../lib/maintenance-mode.js';
import { isCrunchyrollOrder, portalForOrder, wrongProductMessage } from '../../lib/service-product.js';
import { bindingError, inspectBinding, lookupBindingFields, sendDeviceCheckedLookup } from '../../lib/device-binding.js';
import { enforceOrderEnumeration } from '../../lib/order-enumeration.js';
import { adminOrderPreview } from '../../lib/admin-order-preview.js';
import { activeCooldown, sendCooldown } from '../../lib/security-strikes.js';
import { browserLoginBlockedResponse } from '../../lib/official-app-policy.js';
import { requireRecaptchaOrPreauth } from '../../lib/recaptcha-preauth.js';
import { issueLookupTicket } from '../../lib/lookup-ticket.js';
import { takePublicRateLimit } from '../../lib/shared-rate-limit.js';
import { anchorMatches, approvalCountryDecision, assessGeoRisk, countryChoices, countryName, detectedCountry, geoCountries, needsGeoGate, networkLocation, notifyHighGeoRisk, readGeoTicket, recentGeoFailures, requireGeoReview, setGeoTicket } from '../../lib/geo-gate.js';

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
const approvalConsentText = 'أقرّ بأنني جاهز للدخول الآن من تطبيق Crunchyroll الرسمي على الجهاز المختار، وأعلم أن نافذة استقبال رسالة الموافقة تُفتح لمحاولة واحدة فقط (1/1) لمدة 10 دقائق.';
const safeApprovalUrl = value => {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' && /(^|\.)crunchyroll\.com$/i.test(url.hostname) ? url.toString() : null;
  } catch { return null; }
};

async function findOrderByToken(token) {
  const params = new URLSearchParams({
    select: 'id,order_number,service_type,payment_status,security_strikes,acknowledged_at,tracking_token,bound_stream_device_type,bound_stream_device_name,bound_stream_device_fingerprint,locked_device_meta,geo_review_required,phone_country,bound_country,registered_country_code,account_assignments(email_account_id,released_at,email_accounts(account_mode)),' + expiryFields + ',' + lookupBindingFields,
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
  if (!order.acknowledged_at || order.payment_status !== 'paid' || ['failed','suspended_security'].includes(order.status)) {
    response.status(403).json({ message: 'يلزم طلب سارٍ ومدفوع وإقرار الضمان.' }); return;
  }
  if (activeCooldown(order)) { sendCooldown(response, order); return; }
  const binding = inspectBinding(request, order);
  if (!binding.ok) return bindingError(response, order, binding.code);
  const country = detectedCountry(request);
  const verified = readGeoTicket(request, order, 'verified', country);
  if (needsGeoGate(order, country, verified?.country)) {
    response.status(403).json({ code:'GEO_GATE_REQUIRED', message:'تغيّرت دولة اتصالك. أعد إدخال رقم الطلب لتأكيد موقعك الحالي.' }); return;
  }
  if (order.geo_review_required) {
    response.status(423).json({code:'GEO_ADMIN_REVIEW_REQUIRED',
      message:'تم تأكيد موقعك، لكن الموافقة معلّقة مؤقتًا لمراجعة الإدارة. لا تُحتسب عليك مخالفة.'}); return;
  }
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
  const data = await db('rpc/consume_crunchyroll_approval_once', { method: 'POST', body: JSON.stringify({
    p_order_id: order.id,
    p_account_id: activeAssignment(order).email_account_id,
    p_token: order.tracking_token,
    p_binding_hash: order.device_bind_token_hash,
    p_consent_text: approvalConsentText,
    p_category: selecting ? fields.p_category : null,
    p_name: selecting ? fields.p_name : null,
    p_select_device: selecting,
  }) });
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
  if (body.accepted !== true || !['current','other','trusted'].includes(body.device_mode) ||
      (body.device_mode === 'trusted' && (selecting || !order.bound_stream_device_type)) ||
      (selecting && (normalizeOrderNumber(body.order_number) !== normalizeOrderNumber(order.order_number) ||
      !Object.hasOwn(seatCategories, body.device_category)))) {
    return response.status(400).json({ code:'APPROVAL_CONSENT_REQUIRED', message: 'اختر جهاز المشاهدة وأكّد الإقرار النهائي لهذا الطلب.' });
  }
  const locationMode = body.location_mode === 'other' ? 'other' : 'usual';
  if (locationMode === 'other' && body.location_ownership_confirmed !== true) {
    return response.status(400).json({ code:'LOCATION_OWNERSHIP_REQUIRED', message:'أكّد أن الدخول لجهازك الشخصي المعتمد فقط.' });
  }
  const { phone, bound } = geoCountries(order);
  const currentCountry = detectedCountry(request);
  const networkTicket = currentCountry && readGeoTicket(request, order, 'verified', currentCountry);
  if (currentCountry && currentCountry !== phone && currentCountry !== bound &&
      !networkTicket?.networkOnly && locationMode !== 'other')
    return response.status(400).json({ code:'LOCATION_DECLARATION_REQUIRED',
      message:'اتصالك الحالي من خارج دولة رقمك أو دولة الارتباط. اختر «خارج السعودية / VPN» وأكّد أن الجهاز لك.' });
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
    const expectedCategory = /iPhone|iPad|iPod|Macintosh/i.test(ua) ? 'apple' : /Android/i.test(ua) ? 'android' : null;
    const trustedOs = String(order.locked_os_name || '');
    if (!expectedCategory || (selecting ? body.device_category : order.bound_stream_device_type) !== expectedCategory ||
        (trustedOs && !new RegExp(expectedCategory === 'apple' ? 'ios|ipad|iphone|mac' : 'android', 'i').test(trustedOs))) {
      return response.status(403).json({ code:'CURRENT_DEVICE_MISMATCH', message:'جهاز الدخول الحالي لا يطابق نظام الجهاز الموثّق. اختر جهازًا آخر أو راجع بيانات الطلب.' });
    }
  }
  if (locationMode === 'other') {
    const audit = await db('audit_logs', {method:'POST',body:JSON.stringify({actor_type:'customer', action:'crunchyroll_geo_declaration',
      entity_type:'order', entity_id:order.id, metadata:{declared:true, detected_country:detectedCountry(request),
        verified_country:networkTicket?.networkOnly ? null : networkTicket?.country || null,
        device_binding_hash:order.device_bind_token_hash, personal_device_confirmed:true}})}).catch(()=>null);
    if (!audit?.ok) return response.status(503).json({ message:'تعذر تسجيل إقرار موقع الدخول. حاول مجددًا.' });
  }
  const result = await consumeApproval(order, selecting, selecting ? {
    p_category: body.device_category, p_name: cleanText(body.device_label, 100),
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
  if (!await requireRecaptchaOrPreauth(request, response)) return;
  if (!await enforceOrderEnumeration({ request, response, db, orderNumber })) return;
  const query = new URLSearchParams({
    select: 'id,tracking_token,service_type,phone_country,bound_country,registered_country_code,' + expiryFields + ',' + lookupBindingFields,
    or: `(order_number.eq.${orderNumber},order_number.eq.#${orderNumber})`,
    order: 'tracking_token.desc.nullslast,id.asc',
    limit: '1',
  });
  const result = await db(`orders?${query}`);
  if (!result.ok) return response.status(502).json({ message: 'تعذر التحقق من الطلب حاليًا.' });
  const [order] = await result.json();
  if (!order) return response.status(404).json({ message: 'رقم الطلب غير مسجل في البوابة. تأكد من الرقم الموجود في فاتورتك وحاول مجددًا.' });
  if (sendAdministrativeOrderBlock(response, order)) return;
  if (isSubscriptionExpired(order)) return sendSubscriptionExpired(response, order, db);
  if (!isCrunchyrollOrder(order)) return response.status(409).json({ message: wrongProductMessage(order, 'Crunchyroll'), redirectTo: portalForOrder(order) });
  if (String(order.payment_status).toLowerCase() !== 'paid') return response.status(403).json({ message: 'الطلب غير مدفوع أو لم يكتمل بعد.' });
  if (order.status === 'suspended_security') return response.status(403).json({ message: 'الوصول موقوف للمراجعة الأمنية. تواصل مع الدعم.' });
  if (!order.tracking_token) return response.status(409).json({ code: 'ORDER_PREPARING', message: 'طلبك مسجل وقيد التجهيز. حاول مجددًا بعد قليل لعرض حالة التسليم.' });
  const country = detectedCountry(request);
  const verified = readGeoTicket(request, order, 'verified', country);
  if (needsGeoGate(order, country, verified?.country)) {
    const anchor = String(request.body?.lookupAnchor || '');
    if (!/^[a-f0-9]{32,128}$/i.test(anchor)) return response.status(400).json({ message:'تعذر بدء تأكيد الموقع. حدّث الصفحة وحاول مجددًا.' });
    setGeoTicket(response, request, order, 'pending', country, anchor);
    const risk=assessGeoRisk(order,country,String(request.body?.device_timezone||''),await recentGeoFailures(db,order.id));
    return response.status(200).json({ geo_gate_required:true,
      countries:countryChoices.map(code=>({ code, name:countryName(code) })),risk_score:risk.score,
      risk_level:risk.level,phone_last4_required:true,
      message:'ظهر بلد اتصال مختلف عن بلد الطلب. إذا كنت في بلد الطلب، اختره وأدخل آخر ٤ أرقام من جوال سلة للمتابعة.' });
  }
  const normalAnchor=String(request.body?.lookupAnchor||'');
  if(country && /^[a-f0-9]{32,128}$/i.test(normalAnchor))
    setGeoTicket(response,request,order,'verified',country,normalAnchor);
  const ticket = issueLookupTicket(request, order.tracking_token);
  return sendDeviceCheckedLookup(request, response, order, { token: ticket, redirectTo: `/${encodeURIComponent(ticket)}` });
}

async function handleVerifyCountry(request, response) {
  if (request.method !== 'POST') return response.status(405).json({ message:'الطريقة غير مسموحة.' });
  const rate = await allowed(request, 8);
  if (rate === null) return response.status(503).json({ message:'تعذر تشغيل حماية الطلبات مؤقتًا.' });
  if (!rate) return response.status(429).json({ message:'طلبات كثيرة، حاول بعد دقيقة.' });
  const orderNumber = normalizeOrderNumber(request.body?.orderNumber || request.body?.order_number);
  if (!/^\d{1,30}$/.test(orderNumber)) return response.status(400).json({ message:'رقم الطلب غير صالح.' });
  const query = new URLSearchParams({select:'id,order_number,tracking_token,customer_phone,phone_country,bound_country,registered_country_code,device_bind_token_hash,geo_review_required,geo_review_score,geo_review_country,geo_review_resolved_at',
    or:`(order_number.eq.${orderNumber},order_number.eq.#${orderNumber})`,service_type:'eq.crunchyroll',limit:'1'});
  const found = await db(`orders?${query}`);
  if (!found.ok) return response.status(502).json({ message:'تعذر التحقق من الطلب.' });
  const [order] = await found.json();
  const { country, source: locationSource } = networkLocation(request);
  const pending = order && readGeoTicket(request, order, 'pending');
  if (!order?.tracking_token || !anchorMatches(pending, request.body?.lookupAnchor))
    return response.status(403).json({ message:'انتهت جلسة تأكيد الموقع. أعد إدخال رقم الطلب.' });
  if (!country) return response.status(503).json({ message:'تعذر تحديد دولة الاتصال حاليًا. حاول مجددًا.' });
  if (!needsGeoGate(order, country)) {
    const ticket = issueLookupTicket(request, order.tracking_token);
    return sendDeviceCheckedLookup(request, response, order, { ok:true, geo_gate_required:false, token:ticket, redirectTo:`/${encodeURIComponent(ticket)}` });
  }
  const selected = String(request.body?.selected_country || '').toUpperCase();
  const { phone, bound } = geoCountries(order);
  const networkOnly = selected !== country && selected === (phone || bound);
  const risk=assessGeoRisk(order,country,String(request.body?.device_timezone||''),await recentGeoFailures(db,order.id));
  await notifyHighGeoRisk(db,order,country,risk.score);
  if (selected !== country && !networkOnly) {
    await db('audit_logs',{method:'POST',body:JSON.stringify({actor_type:'system',action:'geo_country_selection_mismatch',
      entity_type:'order',entity_id:order.id,metadata:{phone_country:phone,bound_country:bound,
        selected_country:selected,detected_country:country,risk_score:risk.score}})}).catch(()=>null);
    return response.status(400).json({ ok:false,
      error:'الدولة المختارة لا تطابق اتصالك الحالي. اختر الدولة الصحيحة، أو أطفئ الـ VPN / Private Relay ثم اضغط إعادة الفحص.' });
  }
  if(networkOnly || risk.phone_last4_required){
    const digits=String(request.body?.phone_last4||'').replace(/\D/g,'');
    if(!/^\d{4}$/.test(digits))return response.status(400).json({code:'PHONE_LAST4_REQUIRED',message:'أدخل آخر 4 أرقام من جوال سلة لتأكيد ملكية الطلب.'});
    const proof=await db('rpc/verify_order_phone_last4',{method:'POST',body:JSON.stringify({p_order_id:order.id,p_last4:digits})}).catch(()=>null);
    const result=proof?.ok?await proof.json():null;
    if(result?.status!=='verified')return response.status(result?.status==='locked'?423:403).json({code:'PHONE_LAST4_INVALID',message:'آخر 4 أرقام لا تطابق رقم الجوال المسجل في الطلب.'});
  }
  const audit=await db('audit_logs', {method:'POST',body:JSON.stringify({ actor_type:'customer', action:'suspected_geo_verified',
    entity_type:'order', entity_id:order.id, metadata:{ phone_country:phone, bound_country:bound,
      verified_country:networkOnly ? null : country, network_country:country, declared_country:selected,
      location_source:locationSource,
      risk_score:risk.score,device_binding_hash:order.device_bind_token_hash || null,
      device_timezone:String(request.body?.device_timezone || '').slice(0,80) } })}).catch(()=>null);
  if(!audit?.ok)return response.status(503).json({message:'تعذر تسجيل تأكيد الموقع. حاول مجددًا.'});
  if(!networkOnly && !await requireGeoReview(db,order,country,risk))
    return response.status(503).json({message:'تعذر حفظ مراجعة الموقع. حاول مجددًا.'});
  setGeoTicket(response, request, order, 'verified', country, request.body.lookupAnchor, { networkOnly });
  const ticket = issueLookupTicket(request, order.tracking_token);
  return sendDeviceCheckedLookup(request, response, order, { ok:true, geo_gate_required:false, network_country_disagrees:networkOnly, token:ticket, redirectTo:`/${encodeURIComponent(ticket)}` });
}

async function latestScreenMessage(order) {
  const accountId = activeAssignment(order).email_account_id, now = new Date().toISOString();
  const sessionParams = new URLSearchParams({ select: 'started_at', order_id: 'eq.' + order.id, email_account_id: 'eq.' + accountId,
    service_type: 'eq.crunchyroll', expires_at: 'gt.' + now, closed_at: 'is.null', order: 'started_at.desc', limit: '1' });
  const sessions = await db('service_reauth_sessions?' + sessionParams);
  if (!sessions.ok) return { code: 'SEAT_TEMPORARY_ERROR' };
  const [session] = await sessions.json();
  if (!session) return { code: 'REAUTH_REQUIRED' };
  const query = new URLSearchParams({ select: 'id,received_at,encrypted_payload', email_account_id: 'eq.' + accountId,
    received_at: 'gte.' + session.started_at, expires_at: 'gt.' + now, order: 'received_at.desc,id.desc', limit: '1' });
  const result = await db('crunchyroll_mailbox_messages?' + query);
  if (!result.ok) return { code: 'SEAT_TEMPORARY_ERROR' };
  const [row] = await result.json();
  if (!row) return {};
  const payload = decryptSensitivePayload(row.encrypted_payload);
  return payload?.screen?.login ? { row, payload, session } : { code: 'SCREEN_UNVERIFIED' };
}

async function handleMessages(request, response, swapping = false) {
  if (request.method !== (swapping ? 'POST' : 'GET')) return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
  const allowedRefresh = await (swapping ? allowed(request, 8) : allowed(request, 1, 8000));
  if (allowedRefresh === null) return response.status(503).json({ message: 'تعذر تشغيل حماية الطلبات مؤقتًا.' });
  if (!allowedRefresh) {
    return response.status(429).setHeader('Retry-After', swapping ? '60' : '8').json({ message: 'طلبات كثيرة، حاول بعد قليل.' });
  }
  const body = request.body || {};
  const order = await verifiedSeatOrder(request, response, cleanToken(swapping ? body.token : request.query?.token), swapping ? 'swap-screen' : 'messages');
  if (!order) return;
  if (!order.bound_stream_device_type) return sendSeatError(response, { code: 'SEAT_SELECTION_REQUIRED' });
  const { code, row, payload, session } = await latestScreenMessage(order);
  if (code) return sendSeatError(response, { code });
  if (!row) return swapping ? sendSeatError(response, { code: 'SCREEN_SWAP_UNAVAILABLE' }) : response.status(200).json({ messages: [], featured: null });
  const screen = payload.screen;
  const messageCountry = screen.country;
  const { phone, bound } = geoCountries(order);
  const geoTicket = readGeoTicket(request, order, 'verified', detectedCountry(request));
  const approvedCountry = geoTicket?.networkOnly ? null : geoTicket?.country;
  const fields = { p_message_id: row.id, p_name: screen.name || screen.clientAgent,
    p_category: screen.category,
    p_fingerprint: sameCrunchyrollScreenName(screen.name,order.bound_stream_device_name) && order.bound_stream_device_fingerprint
      ? order.bound_stream_device_fingerprint : screen.fingerprint, p_browser: screen.browserBlocked };
  if (swapping) {
    const proof = String(body.owner_proof || '').trim().slice(0, 254);
    if (body.attempt_id !== row.id) return sendSeatError(response, { code: 'MAIL_CHANGED' });
    if (!proof) return sendSeatError(response, { code: 'SCREEN_OWNER_PROOF_INVALID' });
    const result = await applySeat(order, 'swap', { ...fields,
      p_owner_proof: /^[٠-٩۰-۹0-9]{4}$/.test(proof) ? normalizeOrderNumber(proof) : proof });
    return result.code === 'OK' ? response.status(200).json({ ok: true }) : sendSeatError(response, result);
  }
  const checked = await applySeat(order, 'check', fields);
  if (['EXACT_SCREEN_MISMATCH','STREAM_DEVICE_CATEGORY_MISMATCH'].includes(checked.code)) {
    const { recorded_violation: _recorded, ...details } = checked;
    details.can_swap_screen = false;
    const message = screen.browserBlocked ? browserLoginBlockedResponse.message
      : 'تم حجب الموافقة. مقعدك مخصص لـ (' + checked.approved_screen + ') حسب اختيارك.';
    return response.status(403).json({ ...details, message });
  }
  if (checked.code !== 'OK') return sendSeatError(response, checked);
  if (approvalCountryDecision(messageCountry,phone,bound,approvedCountry)==='hold') {
    const heldQuery=new URLSearchParams({select:'metadata',entity_type:'eq.order',entity_id:`eq.${order.id}`,
      action:'eq.crunchyroll_geo_approval_held',order:'created_at.desc',limit:'1'});
    const previous=await db(`audit_logs?${heldQuery}`).catch(()=>null);
    const [prior]=previous?.ok?await previous.json():[];
    if(prior?.metadata?.message_id!==row.id){
      await db('audit_logs', {method:'POST',body:JSON.stringify({actor_type:'system',action:'crunchyroll_geo_approval_held',
        entity_type:'order',entity_id:order.id,metadata:{message_id:row.id,phone_country:phone,bound_country:bound,
          message_country:messageCountry,detected_country:detectedCountry(request),device_category:screen.category}})}).catch(()=>null);
      await db('admin_notifications?on_conflict=dedupe_key',{method:'POST',headers:{Prefer:'resolution=ignore-duplicates'},
        body:JSON.stringify({dedupe_key:`crunchyroll-geo:${row.id}`,category:'security',severity:'warning',
          title:'حُجبت موافقة من دولة مختلفة',message:`الطلب #${order.order_number}: دولة رسالة كرانشي رول ${messageCountry||'غير محددة'} تختلف عن موقع العميل المعتمد.`,
          source:'crunchyroll_geo_security',entity_type:'order',entity_id:order.id,action_tab:'security',action_ref_id:order.id})}).catch(()=>null);
    }
    return response.status(409).json({ code:'APPROVAL_COUNTRY_MISMATCH',
      message:'تم رصد دخول من دولة مختلفة عن موقعك المعتاد. إذا كنت تستخدم VPN فأطفئه، أو اختر «خارج السعودية / VPN» وأكّد ملكية جهازك قبل محاولة جديدة.' });
  }
  if (messageCountry === approvedCountry && messageCountry !== (phone || bound)) {
    const declarationQuery = new URLSearchParams({select:'metadata',entity_type:'eq.order',entity_id:`eq.${order.id}`,
      action:'eq.crunchyroll_geo_declaration',created_at:`gte.${new Date(Date.now()-11*60_000).toISOString()}`,
      order:'created_at.desc',limit:'3'});
    const declared = await db(`audit_logs?${declarationQuery}`);
    const declarations = declared.ok ? await declared.json() : [];
    const ownershipDeclared=declarations.some(item=>item.metadata?.device_binding_hash===order.device_bind_token_hash &&
      item.metadata?.detected_country===approvedCountry && item.metadata?.personal_device_confirmed===true);
    if(approvalCountryDecision(messageCountry,phone,bound,approvedCountry,ownershipDeclared)==='declaration_required') return response.status(409).json({ code:'APPROVAL_COUNTRY_DECLARATION_REQUIRED',
      message:'أكد دخولك من خارج السعودية / VPN وأن هذا جهازك الشخصي قبل عرض الموافقة.' });
  }
  if ((phone||bound||approvedCountry) && messageCountry !== (phone || bound) && order.locked_device_meta?.message_id!==row.id) {
    await db(`orders?id=eq.${encodeURIComponent(order.id)}`, {method:'PATCH',body:JSON.stringify({
      locked_device_meta:{message_id:row.id,message_country:messageCountry,verified_country:approvedCountry,
        device_category:screen.category,recorded_at:new Date().toISOString()}})}).catch(()=>null);
    await db('audit_logs', {method:'POST',body:JSON.stringify({actor_type:'system',action:'crunchyroll_geo_approval_allowed',
      entity_type:'order',entity_id:order.id,metadata:{message_country:messageCountry,
        verified_country:approvedCountry,phone_country:phone,bound_country:bound}})}).catch(()=>null);
  }
  const browserBlocked = screen.browserBlocked || !screen.approval;
  const approvalUrl = browserBlocked ? null : safeApprovalUrl(payload.approvalUrl);
  const verificationCode = !browserBlocked && /^\d{4,8}$/.test(payload.code || '') ? payload.code : null;
  const featured = approvalUrl || verificationCode ? { approvalUrl, code: verificationCode, receivedAt: row.received_at } : null;
  if (!await allowVerification({ db, response, order, account: accountFor(activeAssignment(order)), deliveryId: featured ? row.id : null,
    countRepeat: Boolean(featured && request.query?.extract === '1') })) return;
  if (isSubscriptionExpired(order)) return sendSubscriptionExpired(response, order, db);
  return response.status(200).json({ messages: [{ id: row.id, receivedAt: row.received_at,
    subject: 'رسالة تسجيل دخول من Crunchyroll', deviceLabel: screen.name }], featured, seat: checked.seat });
}

export default async function handler(request, response) {
  if (await blockForMaintenance(request, response)) return;
  const host = String(request.headers.host || '').split(':')[0].toLowerCase();
  if (host.endsWith('.advpro.app') && host !== 'anime.advpro.app') {
    return response.status(403).json({ code:'PORTAL_HOST_MISMATCH', message:'هذا المسار مخصص لبوابة الأنمي فقط.' });
  }
  const { url, key } = config();
  if (!url || !key || !secret()) return response.status(503).json({ message: 'خدمة بوابة كرانشي رول غير متاحة مؤقتًا.' });
  response.setHeader('Cache-Control', 'private, no-store');
  if (request.query?._route === 'verify-country') return handleVerifyCountry(request, response);
  if (request.query?._route === 'select-device') return handleStartReauth(request, response, true);
  if (request.query?._route === 'swap-screen') return response.status(409).json({ code:'STREAM_DEVICE_PERMANENTLY_LOCKED', message:'جهاز المشاهدة المعتمد نهائي ولا يمكن تغييره.' });
  if (request.query?._route === 'messages') return handleMessages(request, response);
  if (request.query?._route === 'start-reauth') return handleStartReauth(request, response, false);
  return handleAccess(request, response);
}
