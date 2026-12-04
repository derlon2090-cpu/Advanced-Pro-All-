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
import { requireRecaptchaOrPreauth } from '../../lib/recaptcha-preauth.js';
import { issueLookupTicket } from '../../lib/lookup-ticket.js';
import { anchorMatches, assessGeoRisk, countryChoices, countryName, detectedCountry, geoCountries, needsGeoGate, notifyHighGeoRisk, readGeoTicket, recentGeoFailures, requireGeoReview, setGeoTicket } from '../../lib/geo-gate.js';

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
  if (!await requireRecaptchaOrPreauth(request, response)) return;
  if (!await enforceOrderEnumeration({ request, response, db, orderNumber })) return;
  const query = new URLSearchParams({ select: 'id,order_number,tracking_token,service_type,phone_country,bound_country,registered_country_code,' + expiryFields + ',' + lookupBindingFields, or: `(order_number.eq.${orderNumber},order_number.eq.#${orderNumber})`, order: 'tracking_token.desc.nullslast,id.asc', limit: '1' });
  const result = await db(`orders?${query}`);
  if (!result.ok) return response.status(502).json({ message: 'تعذر التحقق من الطلب حاليًا.' });
  const [order] = await result.json();
  if (!order) return response.status(404).json({ message: 'رقم الطلب غير مسجل في البوابة. تأكد من الرقم الموجود في فاتورتك وحاول مجددًا.' });
  if (sendAdministrativeOrderBlock(response, order)) return;
  if (isSubscriptionExpired(order)) return sendSubscriptionExpired(response, order, db);
  if (!isChatgptOrder(order)) return response.status(409).json({ message: wrongProductMessage(order, 'ChatGPT'), redirectTo: portalForOrder(order) });
  if (String(order.payment_status).toLowerCase() !== 'paid') return response.status(403).json({ message: 'الطلب غير مدفوع أو لم يكتمل بعد.' });
  if (order.status === 'suspended_security') return response.status(403).json({ message: 'الوصول موقوف للمراجعة الأمنية. تواصل مع الدعم.' });
  if (!order.tracking_token) return response.status(409).json({ code: 'ORDER_PREPARING', message: 'طلبك مسجل وقيد التجهيز. حاول مجددًا بعد قليل لعرض حالة التسليم.' });
  const rate = await takePublicRateLimit({ db, request, scope:'chatgpt_access', limit:12, windowSeconds:60, subject:order.id });
  if (rate === null) return response.status(503).json({ message:'تعذر التحقق من حد الطلبات مؤقتًا.' });
  if (!rate) return response.status(429).setHeader('Retry-After', '60').json({ message: 'طلبات كثيرة، حاول بعد دقيقة.' });
  const country=detectedCountry(request),verified=readGeoTicket(request,order,'verified',country);
  if(needsGeoGate(order,country,verified?.country)){
    const anchor=String(request.body?.lookupAnchor||'');
    if(!/^[a-f0-9]{32,128}$/i.test(anchor))return response.status(400).json({message:'تعذر بدء تأكيد الموقع. حدّث الصفحة وحاول مجددًا.'});
    setGeoTicket(response,request,order,'pending',country,anchor);
    const risk=assessGeoRisk(order,country,String(request.body?.device_timezone||''),await recentGeoFailures(db,order.id));
    await notifyHighGeoRisk(db,order,country,risk.score);
    return response.status(200).setHeader('Cache-Control','private, no-store').json({geo_gate_required:true,
      countries:countryChoices.map(code=>({code,name:countryName(code)})),
      risk_score:risk.score,risk_level:risk.level,phone_last4_required:risk.phone_last4_required,
      message:'رصدنا اتصالًا من دولة مختلفة عن رقم الطلب أو دولة ارتباط الجهاز. أكّد دولة اتصالك الحالي للمتابعة.'});
  }
  const normalAnchor=String(request.body?.lookupAnchor||'');
  if(country && /^[a-f0-9]{32,128}$/i.test(normalAnchor))
    setGeoTicket(response,request,order,'verified',country,normalAnchor);
  const ticket = issueLookupTicket(request, order.tracking_token);
  return sendDeviceCheckedLookup(request, response, order, { token: ticket, redirectTo: `/${encodeURIComponent(ticket)}` });
}

async function handleVerifyCountry(request,response){
  if(request.method!=='POST')return response.status(405).json({message:'الطريقة غير مسموحة.'});
  const rate=await takePublicRateLimit({db,request,scope:'chatgpt_geo_verify',limit:8,windowSeconds:60});
  if(rate===null)return response.status(503).json({message:'تعذر تشغيل حماية الطلبات مؤقتًا.'});
  if(!rate)return response.status(429).json({message:'طلبات كثيرة، حاول بعد دقيقة.'});
  const number=normalizeOrderNumber(request.body?.orderNumber||request.body?.order_number);
  if(!/^\d{1,30}$/.test(number))return response.status(400).json({message:'رقم الطلب غير صالح.'});
  const query=new URLSearchParams({select:'id,order_number,tracking_token,customer_phone,phone_country,bound_country,registered_country_code,device_bind_token_hash,geo_review_required,geo_review_score,geo_review_country,geo_review_resolved_at',
    or:`(order_number.eq.${number},order_number.eq.#${number})`,limit:'1'});
  const found=await db(`orders?${query}`);
  if(!found.ok)return response.status(502).json({message:'تعذر التحقق من الطلب.'});
  const [order]=await found.json(),country=detectedCountry(request);
  const pending=order&&readGeoTicket(request,order,'pending');
  if(!order?.tracking_token||!anchorMatches(pending,request.body?.lookupAnchor))
    return response.status(403).json({message:'انتهت جلسة تأكيد الموقع. أعد إدخال رقم الطلب.'});
  if(!country)return response.status(503).json({message:'تعذر تحديد دولة الاتصال حاليًا.'});
  if(needsGeoGate(order,country)){
    const {phone,bound}=geoCountries(order);
    const risk=assessGeoRisk(order,country,String(request.body?.device_timezone||''),await recentGeoFailures(db,order.id));
    await notifyHighGeoRisk(db,order,country,risk.score);
    const selected=String(request.body?.selected_country||'').toUpperCase();
    if(selected!==country){
      await db('audit_logs',{method:'POST',body:JSON.stringify({actor_type:'system',action:'geo_country_selection_mismatch',
        entity_type:'order',entity_id:order.id,metadata:{phone_country:phone,bound_country:bound,
          selected_country:selected,detected_country:country,risk_score:risk.score}})}).catch(()=>null);
      return response.status(400).json({ok:false,error:'الدولة المختارة لا تطابق اتصالك الحالي. اختر الدولة الصحيحة أو أطفئ الـ VPN ثم أعد الفحص.'});
    }
    if(risk.phone_last4_required){
      const digits=String(request.body?.phone_last4||'').replace(/\D/g,'');
      if(!/^\d{4}$/.test(digits))return response.status(400).json({code:'PHONE_LAST4_REQUIRED',message:'أدخل آخر 4 أرقام من جوال سلة لتأكيد ملكية الطلب.'});
      const proof=await db('rpc/verify_order_phone_last4',{method:'POST',body:JSON.stringify({p_order_id:order.id,p_last4:digits})}).catch(()=>null);
      const result=proof?.ok?await proof.json():null;
      if(result?.status!=='verified')return response.status(result?.status==='locked'?423:403).json({code:'PHONE_LAST4_INVALID',message:'آخر 4 أرقام لا تطابق رقم الجوال المسجل في الطلب.'});
    }
    const audit=await db('audit_logs',{method:'POST',body:JSON.stringify({actor_type:'customer',action:'suspected_geo_verified',
      entity_type:'order',entity_id:order.id,metadata:{phone_country:phone,bound_country:bound,verified_country:country,
        risk_score:risk.score,device_binding_hash:order.device_bind_token_hash||null,
        device_timezone:String(request.body?.device_timezone||'').slice(0,80)}})}).catch(()=>null);
    if(!audit?.ok)return response.status(503).json({message:'تعذر تسجيل تأكيد الموقع. حاول مجددًا.'});
    if(!await requireGeoReview(db,order,country,risk))
      return response.status(503).json({message:'تعذر حفظ مراجعة الموقع. حاول مجددًا.'});
    setGeoTicket(response,request,order,'verified',country,request.body.lookupAnchor);
  }
  const ticket=issueLookupTicket(request,order.tracking_token);
  return sendDeviceCheckedLookup(request,response,order,{ok:true,geo_gate_required:false,token:ticket,redirectTo:`/${encodeURIComponent(ticket)}`});
}

async function handleTotp(request, response) {
  if (request.method !== 'POST') return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
  const token = cleanToken(request.query?.token || request.body?.token);
  if (!token) return response.status(400).json({ message: 'رابط الطلب غير صالح.' });
  const params = new URLSearchParams({
    select: 'id,service_type,security_strikes,acknowledged_at,geo_review_required,phone_country,bound_country,registered_country_code,account_assignments(email_account_id,released_at,email_accounts(account_mode,mailbox_alias,totp_secret)),' + expiryFields + ',' + lookupBindingFields,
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
  const country=detectedCountry(request);
  if(needsGeoGate(order,country,readGeoTicket(request,order,'verified',country)?.country))
    return response.status(403).json({code:'GEO_GATE_REQUIRED',message:'تغيّرت دولة اتصالك. أعد إدخال رقم الطلب لتأكيد موقعك الحالي.'});
  if(order.geo_review_required)
    return response.status(423).json({code:'GEO_ADMIN_REVIEW_REQUIRED',
      message:'تم تأكيد موقعك، لكن إظهار رمز الدخول معلّق مؤقتًا لمراجعة الإدارة دون احتساب مخالفة.'});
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
  if (!account?.totp_secret) return response.status(200).setHeader('Cache-Control', 'private, no-store').json({ required: false, code: null, seconds_remaining: 30, period: 30 });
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
  if (await blockForMaintenance(request, response)) return;
  const host=String(request.headers.host||'').split(':')[0].toLowerCase();
  if(host.endsWith('.advpro.app')&&host!=='gpt.advpro.app')return response.status(403).json({code:'PORTAL_HOST_MISMATCH',message:'هذا المسار مخصص لبوابة ChatGPT فقط.'});
  const { url, key } = config();
  if (!url || !key || !secret()) return response.status(503).json({ message: 'خدمة بوابة ChatGPT غير متاحة مؤقتًا.' });
  if(request.query?._route==='verify-country')return handleVerifyCountry(request,response);
  return ['totp', 'code'].includes(request.query?._route) ? handleTotp(request, response) : handleAccess(request, response);
}
