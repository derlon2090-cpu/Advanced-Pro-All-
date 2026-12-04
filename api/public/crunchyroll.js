import { createHash } from 'node:crypto';
import { seatCategories } from '../../lib/crunchyroll-seat.js';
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
import { allowScopedRate } from '../../lib/fair-rate-limit.js';

const buckets = new Map();
const allowed = (request, limit, windowMs = 60_000) => allowScopedRate(buckets,request,
  {scope:request.query?._route||'portal',limit,windowMs,globalLimit:120});
const config = () => ({ url: process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY });
const db = (path, options = {}) => {
  const { url, key } = config();
  return fetch(`${url}/rest/v1/${path}`, { ...options, headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(options.headers || {}) } });
};
const cleanToken = value => /^[a-zA-Z0-9_-]{16,128}$/.test(String(value || '')) ? String(value) : null;
const secret = () => process.env.DEVICE_DNA_SECRET || process.env.ENCRYPTION_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
const cleanText = (value, max = 800) => String(value || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const approvalConsentText = 'أقرّ بأنني جاهز للدخول الآن من تطبيق Crunchyroll الرسمي على الجهاز المختار، وأعلم أن نافذة استقبال رسالة الموافقة تُفتح لمحاولة واحدة فقط (1/1) لمدة 10 دقائق.';
const tvResetConsentText = 'أقرّ بأنني سُجّلت خروجي من نفس شاشتي الشخصية، وأعلم أن التصفير متاح لمرة واحدة فقط وأن استخدامه لمشاركة الحساب يؤدي لإيقاف الاشتراك دون استرداد.';
const safeApprovalUrl = value => {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' && /(^|\.)crunchyroll\.com$/i.test(url.hostname) ? url.toString() : null;
  } catch { return null; }
};
const rejectedMessage = (order, messageId) => ({
  key: createHash('sha256').update(order.id + ':' + messageId).digest('hex').slice(0, 20),
  reason: order.bound_stream_device_fingerprint || order.crunchyroll_tv_reset_expected_fingerprint
    ? 'device_or_location' : 'device',
});

async function findOrderByToken(token) {
  const params = new URLSearchParams({
    select: 'id,order_number,service_type,payment_status,security_strikes,acknowledged_at,tracking_token,bound_stream_device_type,bound_stream_device_fingerprint,crunchyroll_tv_reset_expected_fingerprint,crunchyroll_tv_reset_count,crunchyroll_tv_reset_at,crunchyroll_approval_consumed_at,crunchyroll_device_permanently_locked,crunchyroll_locked_device_type,account_assignments(email_account_id,released_at,email_accounts(account_mode)),' + expiryFields + ',' + lookupBindingFields,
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
  if (!binding.ok) { bindingError(response, order, binding.code); return; }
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
  const resetPending = !selecting && Boolean(order.crunchyroll_tv_reset_expected_fingerprint);
  const data = await db(resetPending ? 'rpc/consume_crunchyroll_tv_reset_approval' : 'rpc/consume_crunchyroll_approval_with_device', { method: 'POST', body: JSON.stringify({
    p_order_id: order.id,
    p_account_id: activeAssignment(order).email_account_id,
    p_token: order.tracking_token,
    p_binding_hash: order.device_bind_token_hash,
    p_consent_text: approvalConsentText,
    ...(!resetPending ? {
      p_category: selecting ? fields.p_category : null,
      p_name: selecting ? fields.p_name : null,
      p_select_device: selecting,
      p_choice: fields.p_choice,
    } : {}),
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
  TV_RESET_TRUSTED_DEVICE_REQUIRED: [403, 'بعد تصفير الشاشة، اعتمد جهاز المشاهدة الموثّق نفسه لبدء الموافقة.'],
  DEVICE_PERMANENTLY_LOCKED: [403, 'جهاز المشاهدة معتمد نهائيًا لهذا الطلب ولا يمكن تغييره.'],
  DEVICE_CHOICE_REQUIRED: [400, 'اختر جهاز المشاهدة قبل بدء نافذة الموافقة.'],
  APPROVAL_ALREADY_CONSUMED: [409, 'تم استهلاك فرصة الموافقة (1/1) — لا يمكن إعادة الإرسال.'],
};

function sendSeatError(response, result) {
  const [status, message] = seatErrors[result.code] || [502, 'تعذّر التحقق من مقعد المشاهدة حاليًا.'];
  return response.status(status).json({ ...result, message });
}

async function handleStartReauth(request, response, selecting) {
  if (request.method !== 'POST') return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
  const allowedStart = selecting ? allowed(request, 8) : allowed(request, 1, 8000);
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
  if (order.crunchyroll_tv_reset_expected_fingerprint && body.device_mode !== 'trusted')
    return sendSeatError(response, { code:'TV_RESET_TRUSTED_DEVICE_REQUIRED' });
  if (order.crunchyroll_device_permanently_locked &&
    (selecting || body.device_mode !== 'trusted' ||
      (body.device_choice && body.device_choice !== order.crunchyroll_locked_device_type)))
    return sendSeatError(response, { code:'DEVICE_PERMANENTLY_LOCKED' });
  const verifiedSince = new Date(Date.now() - 10 * 60_000).toISOString();
  const vaultParams = new URLSearchParams({ select:'metadata', entity_type:'eq.order', entity_id:`eq.${order.id}`,
    action:'eq.crunchyroll_vault_consent', created_at:`gte.${verifiedSince}`, order:'created_at.desc', limit:'1' });
  const vaultResponse = await db(`audit_logs?${vaultParams}`).catch(() => null);
  if (!vaultResponse?.ok) return response.status(503).json({ message:'تعذر التحقق من فتح بيانات الحساب. حاول مجددًا.' });
  const [vaultProof] = await vaultResponse.json();
  if (vaultProof?.metadata?.device_binding_hash !== order.device_bind_token_hash) {
    return response.status(403).json({ code:'VAULT_VERIFICATION_REQUIRED', message:'افتح بيانات الحساب بعد مطابقة رقم الجوال وإقرار الخزنة قبل بدء الموافقة.' });
  }
  // verifiedSeatOrder has already matched the request to this order's bound portal device.
  // The viewing screen category is independent: a customer may open the portal on Windows and watch on a TV.
  const result = await consumeApproval(order, selecting, selecting ? {
    p_category: body.device_category, p_name: cleanText(body.device_label, 100),
    p_choice:(body.device_choice||body.device_mode)==='current'?'current_device':'other_device',
  } : {p_choice:order.crunchyroll_device_permanently_locked?order.crunchyroll_locked_device_type:
    body.device_choice==='current'?'current_device':'other_device'});
  if (result.code !== 'OK') return sendSeatError(response, result);
  const isPrivate = accountFor(activeAssignment(order))?.account_mode === 'private';
  const payload = { ok: true, ...result, accountMode: isPrivate ? 'private' : 'shared', unlimitedReauth: isPrivate,
    watermark: '#' + order.order_number + ' • ' + String(order.locked_device_fingerprint_hash || '').slice(0, 6).toUpperCase() };
  return response.status(selecting ? 200 : 201).json(payload);
}

async function handleApprovalRecovery(request, response, recover) {
  if (request.method !== (recover ? 'POST' : 'GET')) return response.status(405).json({ message:'الطريقة غير مسموحة.' });
  if (!allowed(request, recover ? 3 : 8)) return response.status(429).json({ message:'طلبات كثيرة، حاول بعد قليل.' });
  const token=cleanToken(recover ? request.body?.token : request.query?.token);
  const order=await verifiedSeatOrder(request,response,token,'approval-recovery');
  if (!order) return;
  const postReset=Number(order.crunchyroll_tv_reset_count||0)===1 && order.crunchyroll_tv_reset_at &&
    order.crunchyroll_approval_consumed_at && Date.parse(order.crunchyroll_approval_consumed_at)>=Date.parse(order.crunchyroll_tv_reset_at);
  const result=await db(postReset ? 'rpc/crunchyroll_tv_reset_recovery' : 'rpc/crunchyroll_approval_recovery',{method:'POST',body:JSON.stringify({
    p_order_id:order.id,p_account_id:activeAssignment(order).email_account_id,
    p_token:order.tracking_token,p_binding_hash:order.device_bind_token_hash,p_recover:recover,
  })}).catch(()=>null);
  if (!result?.ok) return response.status(503).json({ message:'تعذر فحص استرجاع الموافقة حاليًا.' });
  const state=await result.json();
  if (recover && state.code==='OK') return response.status(200).json({ ok:true,postReset:Boolean(postReset),message:'استعدنا فرصة واحدة. افتح بيانات الحساب وأكّد الإقرار ثم ابدأ النافذة الجديدة.' });
  if (recover) return response.status(409).json({ code:state.code,message:state.code==='EMAIL_RECEIVED'
    ?'وصلت رسالة إلى بريد الحساب خلال النافذة؛ لا يمكن إعادة المحاولة تلقائيًا.':
      'لا تتوفر فرصة استرجاع لهذه المحاولة.' });
  return response.status(200).json({ eligible:state.code==='RECOVERY_AVAILABLE',postReset:Boolean(postReset),code:state.code });
}

async function handleTvSelfReset(request, response) {
  if (request.method !== 'POST') return response.status(405).json({ message:'الطريقة غير مسموحة.' });
  if (!allowed(request, 5)) return response.status(429).json({ message:'طلبات كثيرة، حاول بعد قليل.' });
  if (!await requireRecaptchaOrPreauth(request,response)) return;
  const body=request.body||{};
  const order=await verifiedSeatOrder(request,response,cleanToken(body.token),'tv-self-reset');
  if (!order) return;
  if (body.accepted!==true) return response.status(400).json({code:'TV_RESET_CONSENT_REQUIRED',message:'أكّد إقرار تصفير الشاشة أولًا.'});
  const last4=String(body.phoneLast4||'').replace(/[٠-٩۰-۹]/g,digit=>String(digit.charCodeAt(0)%16)).replace(/\D/g,'');
  if (!/^[0-9]{4}$/.test(last4)) return response.status(400).json({code:'PHONE_LAST4_REQUIRED',message:'أدخل آخر 4 أرقام من الجوال المسجّل.'});
  const result=await db('rpc/crunchyroll_tv_self_reset',{method:'POST',body:JSON.stringify({
    p_order_id:order.id,p_account_id:activeAssignment(order).email_account_id,
    p_token:order.tracking_token,p_binding_hash:order.device_bind_token_hash,
    p_last4:last4,p_consent_text:tvResetConsentText,
  })}).catch(()=>null);
  if (!result?.ok) return response.status(503).json({message:'تعذر تصفير الشاشة حاليًا. حاول لاحقًا.'});
  const state=await result.json();
  if (state.code==='OK') return response.status(200).json({ok:true,...state,message:'صُفّرت شاشتك المعتمدة. اعتمد جهاز المشاهدة الموثّق ثم ابدأ نافذة الموافقة لاستقبال الرسالة.'});
  const errors={TV_RESET_USED:[409,'تم استهلاك التصفير الذاتي (1/1) — تواصل مع الدعم.'],
    TV_SCREEN_NOT_VERIFIED:[409,'يلزم توثيق شاشة تلفاز أولًا قبل التصفير.'],
    PHONE_LAST4_INVALID:[401,'الأرقام لا تطابق جوال الطلب.'],
    PHONE_LAST4_LOCKED:[423,'تم قفل التحقق لمدة 30 دقيقة بعد 5 محاولات فاشلة.'],
    PHONE_LAST4_UNAVAILABLE:[409,'رقم الجوال غير متاح لهذا الطلب. تواصل مع الدعم.']};
  const [status,message]=errors[state.code]||seatErrors[state.code]||[403,'تعذر اعتماد التصفير لهذا الطلب.'];
  return response.status(status).json({...state,message});
}

async function handleAccess(request, response) {
  if (request.method !== 'POST') return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
  if (!await requireRecaptchaOrPreauth(request, response)) return;
  if (!allowed(request, 12)) return response.status(429).setHeader('Retry-After', '60').json({ message: 'طلبات كثيرة، حاول بعد دقيقة.' });
  const orderNumber = normalizeOrderNumber(request.body?.orderNumber || request.body?.order_number);
  if (!/^\d{1,30}$/.test(orderNumber)) return response.status(400).json({ message: 'أدخل رقم الطلب بالأرقام فقط.' });
  if (await adminOrderPreview(request, response, db, { or: `(order_number.eq.${orderNumber},order_number.eq.#${orderNumber})` })) return;
  if (!await enforceOrderEnumeration({ request, response, db, orderNumber })) return;
  const query = new URLSearchParams({
    select: 'id,tracking_token,service_type,' + expiryFields + ',' + lookupBindingFields,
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
  return sendDeviceCheckedLookup(request, response, order, { token: order.tracking_token, redirectTo: `/${encodeURIComponent(order.tracking_token)}` });
}

async function latestScreenMessage(order, allowMismatch = false) {
  const accountId = activeAssignment(order).email_account_id, now = new Date().toISOString();
  const sessionParams = new URLSearchParams({ select: 'started_at', order_id: 'eq.' + order.id, email_account_id: 'eq.' + accountId,
    service_type: 'eq.crunchyroll', expires_at: 'gt.' + now, closed_at: 'is.null', order: 'started_at.desc', limit: '1' });
  const sessions = await db('service_reauth_sessions?' + sessionParams);
  if (!sessions.ok) return { code: 'SEAT_TEMPORARY_ERROR' };
  const [session] = await sessions.json();
  if (!session) return { code: 'REAUTH_REQUIRED' };
  const query = new URLSearchParams({ select: 'id,received_at,encrypted_payload', email_account_id: 'eq.' + accountId,
    received_at: 'gte.' + session.started_at, expires_at: 'gt.' + now, order: 'received_at.desc,id.desc', limit: '20' });
  const result = await db('crunchyroll_mailbox_messages?' + query);
  if (!result.ok) return { code: 'SEAT_TEMPORARY_ERROR' };
  const shared=accountFor(activeAssignment(order))?.account_mode!=='private';
  let ignoredMessageId=null, ignored=null, fallback=null;
  const matches=[];
  for (const row of await result.json()) {
    const payload=decryptSensitivePayload(row.encrypted_payload), screen=payload?.screen;
    if (!screen?.login) continue;
    if (screen.browserBlocked) { ignoredMessageId ??= row.id; ignored ??= {row,payload}; continue; }
    if ((shared||order.crunchyroll_device_permanently_locked) && !allowMismatch && (screen.category!==order.bound_stream_device_type ||
      ((order.crunchyroll_tv_reset_expected_fingerprint || order.bound_stream_device_fingerprint) &&
        screen.fingerprint!==(order.crunchyroll_tv_reset_expected_fingerprint || order.bound_stream_device_fingerprint)))) {
      ignoredMessageId ??= row.id;
      ignored ??= {row,payload};
      continue;
    }
    if(payload.approvalUrl||payload.code){matches.push({row,payload});continue}
    fallback ??= {row,payload};
  }
  return matches.length ? {...matches[0],matches,ignoredMessageId,ignored} :
    fallback ? {...fallback,matches:[],ignoredMessageId,ignored} : { ignoredMessageId,ignored,matches:[] };
}

async function auditResetRejection(order, messageId) {
  const result=await db('rpc/audit_crunchyroll_reset_rejection',{method:'POST',body:JSON.stringify({
    p_order_id:order.id,p_account_id:activeAssignment(order).email_account_id,
    p_token:order.tracking_token,p_binding_hash:order.device_bind_token_hash,
    p_message_id:messageId,
  })}).catch(()=>null);
  return result?.ok && (await result.json()).code==='OK';
}

async function handleMessages(request, response, swapping = false) {
  if (request.method !== (swapping ? 'POST' : 'GET')) return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
  const allowedRefresh = swapping ? allowed(request, 8) : allowed(request, 1, 4500);
  if (!allowedRefresh) {
    return response.status(429).setHeader('Retry-After', swapping ? '60' : '5').json({ message: 'طلبات كثيرة، حاول بعد قليل.' });
  }
  const body = request.body || {};
  const order = await verifiedSeatOrder(request, response, cleanToken(swapping ? body.token : request.query?.token), swapping ? 'swap-screen' : 'messages');
  if (!order) return;
  if (swapping && order.crunchyroll_device_permanently_locked)
    return sendSeatError(response,{code:'DEVICE_PERMANENTLY_LOCKED'});
  if (!order.bound_stream_device_type) return sendSeatError(response, { code: 'SEAT_SELECTION_REQUIRED' });
  const { code, row, payload, ignoredMessageId, ignored, matches=[] } = await latestScreenMessage(order, swapping);
  if (code) return sendSeatError(response, { code });
  if (!swapping && ignored && accountFor(activeAssignment(order))?.account_mode==='private') {
    const screen=ignored.payload.screen, fields={p_message_id:ignored.row.id,
      p_name:screen.name||screen.clientAgent,p_category:screen.category,
      p_fingerprint:screen.fingerprint,p_browser:screen.browserBlocked};
    if(order.crunchyroll_tv_reset_expected_fingerprint){
      await db('rpc/crunchyroll_tv_reset_screen_check',{method:'POST',body:JSON.stringify({
        p_order_id:order.id,p_account_id:activeAssignment(order).email_account_id,
        p_token:order.tracking_token,p_binding_hash:order.device_bind_token_hash,
        p_message_id:ignored.row.id,p_fingerprint:screen.fingerprint,
        p_name:screen.name,p_category:screen.category,
      })}).catch(()=>null);
    } else await applySeat(order,'check',fields);
  }
  if (ignoredMessageId && order.crunchyroll_tv_reset_expected_fingerprint &&
    !await auditResetRejection(order,ignoredMessageId))
    return response.status(503).json({message:'تعذر توثيق رسالة الجهاز غير المطابقة.'});
  if (!row) return swapping ? sendSeatError(response, { code: 'SCREEN_SWAP_UNAVAILABLE' }) : response.status(200).json({
    messages: [], featured: null, rejected: ignoredMessageId ? rejectedMessage(order,ignoredMessageId) : null,
  });
  const screen = payload.screen;
  const fields = { p_message_id: row.id, p_name: screen.name || screen.clientAgent,
    p_category: screen.category, p_fingerprint: screen.fingerprint, p_browser: screen.browserBlocked };
  if (!swapping && order.crunchyroll_tv_reset_expected_fingerprint) {
    const checkedReset = await db('rpc/crunchyroll_tv_reset_screen_check', { method:'POST', body:JSON.stringify({
      p_order_id:order.id,p_account_id:activeAssignment(order).email_account_id,
      p_token:order.tracking_token,p_binding_hash:order.device_bind_token_hash,
      p_message_id:row.id,p_fingerprint:screen.fingerprint,p_name:screen.name,p_category:screen.category,
    }) }).catch(() => null);
    if (!checkedReset?.ok) return response.status(503).json({ message:'تعذر التحقق من شاشة إعادة الدخول حاليًا.' });
    const resetState=await checkedReset.json();
    if (resetState.code==='SCREEN_UNVERIFIED') return response.status(200).json({
      messages:[],featured:null,rejected:rejectedMessage(order,row.id),
    });
    if (resetState.code==='EXACT_SCREEN_MISMATCH') {
      if(!await auditResetRejection(order,row.id))
        return response.status(503).json({message:'تعذر توثيق رفض الجهاز المختلف.'});
      const { recorded_violation: _recorded, ...details }=resetState;
      return response.status(403).json({ ...details,message:'رُفضت الموافقة لأن اسم الشاشة وموقعها لا يطابقان الشاشة الموثّقة قبل التصفير.' });
    }
    if (resetState.code!=='MATCH') return sendSeatError(response,resetState);
  }
  if (swapping) {
    const proof = String(body.owner_proof || '').trim().slice(0, 254);
    if (body.attempt_id !== row.id) return sendSeatError(response, { code: 'MAIL_CHANGED' });
    if (!proof) return sendSeatError(response, { code: 'SCREEN_OWNER_PROOF_INVALID' });
    const result = await applySeat(order, 'swap', { ...fields,
      p_owner_proof: /^[٠-٩۰-۹0-9]{4}$/.test(proof) ? normalizeOrderNumber(proof) : proof });
    return result.code === 'OK' ? response.status(200).json({ ok: true }) : sendSeatError(response, result);
  }
  const checked = await applySeat(order, 'check', fields);
  if (checked.code==='SCREEN_UNVERIFIED') return response.status(200).json({
    messages:[],featured:null,rejected:rejectedMessage(order,row.id),
  });
  if (['EXACT_SCREEN_MISMATCH','STREAM_DEVICE_CATEGORY_MISMATCH'].includes(checked.code)) {
    const { recorded_violation: _recorded, ...details } = checked;
    if(order.crunchyroll_device_permanently_locked)details.can_swap_screen=false;
    const message = screen.browserBlocked ? browserLoginBlockedResponse.message
      : 'تم حجب الموافقة. مقعدك مخصص لـ (' + checked.approved_screen + ') حسب اختيارك.';
    return response.status(403).json({ ...details, message });
  }
  if (checked.code !== 'OK') return sendSeatError(response, checked);
  if (order.crunchyroll_device_permanently_locked) {
    const recorded=await db('rpc/record_crunchyroll_locked_device_mail',{method:'POST',body:JSON.stringify({
      p_order_id:order.id,p_account_id:activeAssignment(order).email_account_id,
      p_token:order.tracking_token,p_binding_hash:order.device_bind_token_hash,
      p_message_id:row.id,p_category:screen.category,p_fingerprint:screen.fingerprint,
      p_name:screen.name,p_os:screen.os,p_app:screen.clientAgent,p_location:screen.location,
    })}).catch(()=>null);
    if(!recorded?.ok) return response.status(503).json({message:'تعذر توثيق الجهاز المعتمد حاليًا.'});
    const state=await recorded.json();
    if(state.code!=='OK') return sendSeatError(response,state);
  }
  const browserBlocked = screen.browserBlocked || !(payload.approvalUrl||payload.code);
  const approvalUrl = browserBlocked ? null : safeApprovalUrl(payload.approvalUrl);
  const verificationCode = !browserBlocked && /^\d{4,8}$/.test(payload.code || '') ? payload.code : null;
  const featured = approvalUrl || verificationCode ? { approvalUrl, code: verificationCode, receivedAt: row.received_at } : null;
  if (!await allowVerification({ db, response, order, account: accountFor(activeAssignment(order)), deliveryId: featured ? row.id : null,
    countRepeat: Boolean(featured && request.query?.extract === '1') })) return;
  if (isSubscriptionExpired(order)) return sendSubscriptionExpired(response, order, db);
  const messages=(matches.length ? matches : [{row,payload}]).map(item=>{
    const matchedScreen=item.payload.screen,blocked=matchedScreen.browserBlocked||!(item.payload.approvalUrl||item.payload.code);
    return {id:item.row.id,receivedAt:item.row.received_at,
      subject:'رسالة تسجيل دخول من Crunchyroll',deviceLabel:matchedScreen.name,
      approvalUrl:blocked?null:safeApprovalUrl(item.payload.approvalUrl),
      code:!blocked&&/^\d{4,8}$/.test(item.payload.code||'')?item.payload.code:null};
  });
  return response.status(200).json({ messages, featured, seat: checked.seat,
    rejected:ignoredMessageId?rejectedMessage(order,ignoredMessageId):null });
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
  if (request.query?._route === 'select-device') return handleStartReauth(request, response, true);
  if (request.query?._route === 'recovery-status') return handleApprovalRecovery(request,response,false);
  if (request.query?._route === 'recover-approval') return handleApprovalRecovery(request,response,true);
  if (request.query?._route === 'tv-self-reset') return handleTvSelfReset(request,response);
  if (request.query?._route === 'swap-screen') return handleMessages(request, response, true);
  if (request.query?._route === 'messages') return handleMessages(request, response);
  if (request.query?._route === 'start-reauth') return handleStartReauth(request, response, false);
  return handleAccess(request, response);
}
