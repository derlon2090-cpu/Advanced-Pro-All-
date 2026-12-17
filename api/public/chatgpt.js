import { allowVerification } from '../../lib/verification-burst.js';
import { expiryFields, isSubscriptionExpired, sendAdministrativeOrderBlock, sendSubscriptionExpired } from '../../lib/subscription-expiry.js';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { normalizeOrderNumber } from '../../lib/order-number.js';
import { generateTotp } from '../../lib/totp.js';
import { decryptTotpSecret } from '../../lib/credential-secrets.js';
import { takePublicRateLimit, trustedClientIp } from '../../lib/shared-rate-limit.js';
import { blockForMaintenance } from '../../lib/maintenance-mode.js';
import { isChatgptOrder, portalForOrder, wrongProductMessage } from '../../lib/service-product.js';
import { bindingError, inspectBinding, lookupBindingFields, sendDeviceCheckedLookup } from '../../lib/device-binding.js';
import { enforceOrderEnumeration } from '../../lib/order-enumeration.js';
import { adminOrderPreview } from '../../lib/admin-order-preview.js';
import { activeCooldown, sendCooldown } from '../../lib/security-strikes.js';
import { revealInboundPayload } from '../../lib/inbound-verification.js';
import { requireLookupHoneypot } from '../../lib/lookup-honeypot.js';
import { lookupFailureGuard } from '../../lib/lookup-failure-guard.js';
import { recoverSallaLookup, sallaLookupUnavailable } from '../../lib/salla-lookup-recovery.js';
import { issueLookupTicket } from '../../lib/lookup-ticket.js';
import { portalRoute } from '../../lib/portal-routing.js';
import { staticErrorMessage } from '../../lib/static-error-messages.js';
import { disallowedMutationOrigin } from '../../lib/request-origin.js';

const clientIp = request => trustedClientIp(request) || 'unknown';
const config = () => ({ url: process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY });
const db = (path, options = {}) => {
  const { url, key } = config();
  return fetch(`${url}/rest/v1/${path}`, { ...options, headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(options.headers || {}) } });
};
const cleanToken = value => /^[a-zA-Z0-9_-]{16,128}$/.test(String(value || '')) ? String(value) : null;
const secret = () => process.env.DEVICE_DNA_SECRET || process.env.ENCRYPTION_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
const deviceSession = (request, orderId) => {
  const cookie = String(request.headers.cookie || '').split(';').map(part => part.trim()).find(part => part.startsWith('ap_device='));
  if (!cookie || !secret()) return null;
  const parts = decodeURIComponent(cookie.slice('ap_device='.length)).split('.');
  if (parts.length !== 4) return null;
  const [sessionOrderId, physicalHash, expires, supplied] = parts;
  if (sessionOrderId !== orderId || !/^[a-f0-9]{64}$/.test(physicalHash) || Number(expires) <= Math.floor(Date.now() / 1000)) return null;
  const expected = createHmac('sha256', secret()).update(`${sessionOrderId}.${physicalHash}.${expires}`).digest('hex');
  return supplied.length === expected.length && timingSafeEqual(Buffer.from(supplied), Buffer.from(expected)) ? { physicalHash } : null;
};

async function handleAccess(request, response) {
  if (request.method !== 'POST') return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
  const orderNumber = normalizeOrderNumber(request.body?.orderNumber || request.body?.order_number);
  if (!/^\d{1,30}$/.test(orderNumber)) return response.status(400).json({ message: 'أدخل رقم الطلب بالأرقام فقط.' });
  if (await adminOrderPreview(request, response, db, { or: `(order_number.eq.${orderNumber},order_number.eq.#${orderNumber})` })) return;
  if (!await requireLookupHoneypot(request, response)) return;
  let guard;
  try { guard=await lookupFailureGuard({request,db,orderNumber}); }
  catch { return response.status(503).json({code:'TEMP_UNAVAILABLE',message:'تعذر تشغيل حماية الاستعلام مؤقتًا.'}); }
  if (guard.blocked) return response.status(429).setHeader('Retry-After',String(guard.retry_after||60)).json({code:'RATE_LIMITED',message:'محاولات كثيرة. حاول لاحقًا.'});
  const query = new URLSearchParams({ select: 'id,tracking_token,service_type,portal_type,' + expiryFields + ',' + lookupBindingFields, or: `(reference_id.eq.${orderNumber},salla_reference_id.eq.${orderNumber},salla_order_id.eq.${orderNumber},order_number.eq.${orderNumber},order_number.eq.#${orderNumber})`, order: 'tracking_token.desc.nullslast,id.asc', limit: '1' });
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
  const route = portalRoute(order, 'main');
  if (route) return response.status(409).json({ ...route, explanation: await staticErrorMessage({ code: route.code === 'no_portal_product' ? 'NO_PORTAL_PRODUCT' : 'WRONG_PORTAL' }) });
  if (!isChatgptOrder(order)) return response.status(409).json({ message: wrongProductMessage(order, 'ChatGPT'), redirectTo: portalForOrder(order) });
  if (String(order.payment_status).toLowerCase() !== 'paid') return response.status(403).json({ message: 'الطلب غير مدفوع أو لم يكتمل بعد.' });
  if (order.status === 'suspended_security') return response.status(403).json({ message: 'الوصول موقوف للمراجعة الأمنية. تواصل مع الدعم.' });
  if (!order.tracking_token) return response.status(409).json({ code: 'ORDER_PREPARING', message: 'طلبك مسجل وقيد التجهيز. حاول مجددًا بعد قليل لعرض حالة التسليم.' });
  const rate = await takePublicRateLimit({ db, request, scope:'chatgpt_access', limit:12, windowSeconds:60, subject:order.id });
  if (rate === null) return response.status(503).json({ message:'تعذر التحقق من حد الطلبات مؤقتًا.' });
  if (!rate) return response.status(429).setHeader('Retry-After', '60').json({ message: 'طلبات كثيرة، حاول بعد دقيقة.' });
  const ticket = issueLookupTicket(request, order.tracking_token);
  return sendDeviceCheckedLookup(request, response, order, { token: ticket, redirectTo: `/${encodeURIComponent(ticket)}` });
}

async function handleTotp(request, response) {
  if (request.method !== 'POST') return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
  const token = cleanToken(request.query?.token || request.body?.token);
  if (!token) return response.status(400).json({ message: 'رابط الطلب غير صالح.' });
  const params = new URLSearchParams({
    select: 'id,service_type,security_strikes,acknowledged_at,account_assignments(email_account_id,released_at,email_accounts(account_mode,mailbox_alias,totp_secret)),' + expiryFields + ',' + lookupBindingFields,
    tracking_token: `eq.${token}`,
    limit: '1',
  });
  const result = await db(`orders?${params}`);
  if (!result.ok) return response.status(502).json({ message: 'تعذر توليد رمز 2FA حاليًا.' });
  const [order] = await result.json();
  if (!order) return response.status(404).json({ message: 'لم يتم العثور على اشتراك ChatGPT.' });
  if (sendAdministrativeOrderBlock(response, order)) return;
  if (isSubscriptionExpired(order)) return sendSubscriptionExpired(response, order, db);
  if (!isChatgptOrder(order)) return response.status(409).json({ message: wrongProductMessage(order, 'ChatGPT'), redirectTo: portalForOrder(order) });
  if (request.body?.officialAppConfirmed !== true) {
    return response.status(403).json({ code: 'OFFICIAL_APP_CONFIRMATION_REQUIRED', message: 'أكد أنك تسجّل الدخول من تطبيق ChatGPT الرسمي قبل إظهار الكود.' });
  }
  if (activeCooldown(order)) return sendCooldown(response, order);
  if (!order.acknowledged_at) return response.status(403).json({ message: 'يجب الموافقة على إقرار الضمان أولًا.' });
  const binding = inspectBinding(request, order);
  if (!binding.ok) return bindingError(response, order, binding.code);
  if (order.status === 'suspended_security') return response.status(403).json({ message: 'الوصول موقوف للمراجعة الأمنية.' });
  if (request.query?._route === 'totp') {
    const rate = await takePublicRateLimit({ db, request, scope:'chatgpt_totp', limit:1, windowSeconds:8, subject:order.id });
    if (rate === null) return response.status(503).json({ message:'تعذر التحقق من حد الطلبات مؤقتًا.' });
    if (!rate) return response.status(429).setHeader('Retry-After', '8').json({ message: 'لحماية الرمز، انتظر 8 ثوانٍ قبل إعادة الطلب.' });
  }
  const assignment = order.account_assignments?.find(item => !item.released_at);
  const account = Array.isArray(assignment?.email_accounts) ? assignment.email_accounts[0] : assignment?.email_accounts;
  const accountId = assignment?.email_account_id;
  if (!accountId) return response.status(409).json({ code: 'ACCOUNT_PREPARING', message: 'الحساب قيد التجهيز. حاول مجددًا بعد قليل.' });
  if (accountId) {
    const since = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    const alerts = await db(`audit_logs?select=id,metadata,created_at&entity_type=eq.email_account&entity_id=eq.${encodeURIComponent(accountId)}&action=eq.app_only_browser_login_detected&created_at=gte.${encodeURIComponent(since)}&order=created_at.desc&limit=1`);
    if (!alerts.ok) return response.status(502).json({ message: 'تعذر التحقق من بيئة تسجيل الدخول.' });
    const [alert] = await alerts.json();
    if (alert) {
      await db('audit_logs', { method: 'POST', body: JSON.stringify({ actor_type: 'system', action: 'chatgpt_totp_browser_blocked', entity_type: 'order', entity_id: order.id, metadata: { source_alert_id: alert.id, client_agent: alert.metadata?.client_agent || null } }) }).catch(() => null);
      return response.status(403).setHeader('Cache-Control', 'private, no-store').json({ code: 'BROWSER_LOGIN_BLOCKED', message: 'تم حظر الكود — يرجى استخدام تطبيق ChatGPT الرسمي فقط' });
    }
  }
  const windowReply = await db('rpc/chatgpt_verification_window', { method: 'POST', body: JSON.stringify({
    p_order_id: order.id, p_account_id: accountId, p_tracking_token: token,
    p_binding_hash: order.device_bind_token_hash, p_start: request.body?.startVerification === true,
  }) }).catch(() => null);
  if (!windowReply?.ok) return response.status(503).json({ code: 'VERIFICATION_UNAVAILABLE', message: 'تعذر بدء نافذة التحقق مؤقتًا.' });
  const verificationWindow = await windowReply.json().catch(() => null);
  if (verificationWindow?.code === 'BUSY') return response.status(409).json({ code: 'VERIFICATION_BUSY', message: 'توجد نافذة تحقق نشطة لطلب آخر على هذا الحساب. حاول بعد انتهاء النافذة.' });
  if (verificationWindow?.code !== 'OK') return response.status(409).json({ code: verificationWindow?.code || 'VERIFICATION_UNAVAILABLE', message: 'اضغط طلب الرمز لبدء نافذة تحقق جديدة.' });
  if (account?.mailbox_alias) {
    const inbox = await db('inbound_verification_messages?' + new URLSearchParams({ select:'id,encrypted_payload,received_at', target_account_email:'eq.' + account.mailbox_alias, service_type:'eq.chatgpt', message_type:'eq.verification_code', received_at:'gte.' + verificationWindow.started_at, order:'received_at.desc', limit:'1' }));
    if (inbox.ok) {
      const [message] = await inbox.json(), inbound = revealInboundPayload(message);
      if (message && Date.parse(message.received_at) < Date.parse(verificationWindow.expires_at) && /^\d{4,9}$/.test(inbound.code || '')) {
        if (!await allowVerification({ db, response, order, account, deliveryId:message.id, countRepeat:true })) return;
        return response.status(200).setHeader('Cache-Control', 'private, no-store').json({ required:true, code:inbound.code, seconds_remaining:60, period:60, source:'inbound_email', received_at:message.received_at });
      }
    }
  }
  if (!account?.totp_secret) return response.status(200).setHeader('Cache-Control', 'private, no-store').json({ required: false, pending: Boolean(account?.mailbox_alias), source:account?.mailbox_alias?'inbound_email':null, code: null, seconds_remaining: 30, period: 30 });
  try {
    const secret = decryptTotpSecret(account.totp_secret);
    if (!secret) throw new Error('totp_secret_unavailable');
    const totp = generateTotp(secret);
    if (!await allowVerification({ db, response, order, account })) return;
    if (isSubscriptionExpired(order)) return sendSubscriptionExpired(response, order, db);
    await db('audit_logs',{method:'POST',body:JSON.stringify({actor_type:'customer',action:'chatgpt_2fa_requested',entity_type:'order',entity_id:order.id,metadata:{portal:'gpt',ip:clientIp(request)}})}).catch(()=>null);
    return response.status(200).setHeader('Cache-Control', 'private, no-store').json({ required: true, ...totp });
  } catch {
    return response.status(503).json({ message: 'إعداد 2FA لهذا الحساب يحتاج مراجعة من الإدارة.' });
  }
}

export default async function handler(request, response) {
  if (disallowedMutationOrigin(request)) return response.status(403).json({ code:'ORIGIN_FORBIDDEN' });
  if (await blockForMaintenance(request, response)) return;
  const host=String(request.headers.host||'').split(':')[0].toLowerCase();
  if(host.endsWith('.advpro.app')&&host!=='gpt.advpro.app')return response.status(403).json({code:'PORTAL_HOST_MISMATCH',message:'هذا المسار مخصص لبوابة ChatGPT فقط.'});
  const { url, key } = config();
  if (!url || !key || !secret()) return response.status(503).json({ message: 'خدمة بوابة ChatGPT غير متاحة مؤقتًا.' });
  return ['totp', 'code'].includes(request.query?._route) ? handleTotp(request, response) : handleAccess(request, response);
}
