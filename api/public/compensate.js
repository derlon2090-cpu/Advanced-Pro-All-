import { logoutDeclarationVersion, logoutDeclarationRequired, logoutDeclarationNote } from '../../lib/logout-declaration.js';
import {seatSupport} from '../../lib/seat-support.js';
import { resolveLookupTicket } from '../../lib/lookup-ticket.js';
import { protectJson } from '../../lib/proof-redaction.js';
import { clean, checkTicket, signTicket, sessionProof } from '../../lib/session-proof.js';
import { evidencePhash } from '../../lib/evidence-hash.js';
import { isSubscriptionExpired, sendAdministrativeOrderBlock, sendSubscriptionExpired } from '../../lib/subscription-expiry.js';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { reputationForOrder } from '../../lib/customer-reputation.js';
import { blockForMaintenance } from '../../lib/maintenance-mode.js';
import { bindingError, detailsBinding, resetFields } from '../../lib/device-binding.js';
import { disallowedMutationOrigin } from '../../lib/request-origin.js';
import { takePublicRateLimit } from '../../lib/shared-rate-limit.js';

const db = (path, options = {}) => {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return fetch(`${url}/rest/v1/${path}`, { ...options, headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(options.headers || {}) } });
};
const cleanToken = value => /^[a-zA-Z0-9_-]{16,128}$/.test(String(value || '')) ? String(value) : '';
const secret = () => process.env.DEVICE_DNA_SECRET || process.env.ENCRYPTION_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
function verifiedDevice(request, orderId) {
  const cookie = String(request.headers.cookie || '').split(';').map(part => part.trim()).find(part => part.startsWith('ap_device='));
  if (!cookie || !secret()) return null;
  let decoded = '';
  try { decoded = decodeURIComponent(cookie.slice(10)); } catch { return null; }
  const parts=decoded.split('.');
  if(parts.length!==4 || !/^\d+$/.test(parts[2]))return null;
  const [cookieOrderId, physicalHash, expires, supplied] = parts;
  if (cookieOrderId !== orderId || !/^[a-f0-9]{64}$/.test(physicalHash) || !/^[a-f0-9]{64}$/i.test(String(supplied || '')) || Number(expires) <= Math.floor(Date.now() / 1000)) return null;
  const expected = createHmac('sha256', secret()).update(`${cookieOrderId}.${physicalHash}.${expires}`).digest('hex');
  const actualBuf = Buffer.from(supplied.toLowerCase(), 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  return actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf) ? physicalHash : null;
}

export function compensationEligibility(order, now = new Date()) {
  const paid = String(order?.payment_status || '').toLowerCase() === 'paid';
  const subscriptionActive = Boolean(order?.expires_at && new Date(order.expires_at) > now && order.status !== 'expired');
  const warrantyActive = Boolean(order?.has_warranty && order.warranty_expires_at && new Date(order.warranty_expires_at) > now);
  const hasViolation = Number(order?.security_strikes || 0) > 0 || order?.status === 'suspended_security';
  const reason = !paid ? 'الطلب غير مدفوع أو لم يكتمل بعد.' : !subscriptionActive ? 'انتهت مدة الاشتراك الأساسية لهذا الطلب.' : !warrantyActive ? 'انتهت مدة الضمان أو أن المنتج غير مشمول بالضمان.' : hasViolation ? 'الطلب غير مؤهل لوجود مخالفة أمنية مؤكدة مسجّلة عليه.' : null;
  return { paid, subscriptionActive, warrantyActive, hasViolation, eligible: paid && subscriptionActive && warrantyActive && !hasViolation, reason, errorCode: !subscriptionActive || !warrantyActive ? 'WARRANTY_EXPIRED' : null };
}

export default async function handler(request, response) {
  protectJson(response);
  if (disallowedMutationOrigin(request)) return response.status(403).json({ code:'ORIGIN_FORBIDDEN' });
  if (await blockForMaintenance(request, response)) return;
  if (!['GET', 'POST'].includes(request.method)) return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
  if (request.query?._route==='seat-help') return seatSupport(request,response,db);
  const presented=String(request.query?.token||request.body?.token||'');
  const token=presented.startsWith('lt_')?resolveLookupTicket(request,presented):cleanToken(presented);
  if(!token&&presented.startsWith('lt_'))return response.status(403).json({code:'INVALID_TICKET'});
  if (!token || !(process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL) || !process.env.SUPABASE_SERVICE_ROLE_KEY) return response.status(400).json({ message: 'رابط الطلب غير صالح.' });
  const rate = await takePublicRateLimit({ db, request, scope: request.method === 'POST' ? 'compensate_post' : 'compensate_get', limit: request.method === 'POST' ? 10 : 30, windowSeconds: 60, subject: token.slice(0, 64) });
  if(rate===null)return response.status(503).json({code:'RATE_UNAVAILABLE'});
  if (rate === false || rate?.allowed === false || rate?.ok === false) {
    const retryAfter = Number(rate?.retryAfter || rate?.retry_after || 60);
    return response.status(429).setHeader('Retry-After', String(retryAfter)).json({ code: 'RATE_LIMITED', message: 'محاولات كثيرة. حاول مجدداً بعد قليل.' });
  }
  const orderResult = await db(`orders?select=id,store_id,order_number,product_name,product_auth_mode,service_type,bound_stream_device_type,reminder_email,security_strikes,has_warranty,expires_at,starts_at,warranty_expires_at,renewal_url,referral_code,status,locked_device_name,locked_device_fingerprint_hash,device_bind_token_hash,locked_browser_fingerprint_hash,locked_browser_family,locked_os_name,registered_country_code,cooldown_until,${resetFields}&tracking_token=eq.${encodeURIComponent(token)}&limit=1`);
  if (!orderResult.ok) return response.status(502).json({ message: 'تعذر التحقق من الطلب.' });
  const [order] = await orderResult.json();
  if (!order) return response.status(404).json({ message: 'الطلب غير موجود.' });
  const decisionOnly=order.status==='suspended'&&order.service_type==='crunchyroll'&&request.method==='GET';
  if (!decisionOnly&&sendAdministrativeOrderBlock(response, order)) return;
  if (isSubscriptionExpired(order)) return sendSubscriptionExpired(response, order, db);
  const binding = detailsBinding(request, response, order), deviceAllowed = binding.legacy ? verifiedDevice(request, order.id) : binding.ok;
  const proof=sessionProof(order,binding.legacy?deviceAllowed:deviceAllowed&&(order.locked_device_fingerprint_hash||order.device_bind_token_hash));
  const invitation=request.headers?.['x-logout-review']??request.body?.logout_review;
  if(invitation!==undefined&&(!checkTicket(invitation,order.id,proof,'logout-review')||order.service_type!=='crunchyroll'))
    return response.status(403).json({message:'انتهت صلاحية رابط المراجعة أو لم يتطابق الجهاز.'});
  const ticket=request.body?.ticket??request.query?.ticket;
  if((ticket!==undefined||request.method==='POST') && (!checkTicket(ticket,order.id,proof)||
    (request.method==='POST'&&!checkTicket(request.body?.evidence_nonce,order.id,proof,'evidence'))))
    return response.status(403).json({code:'INVALID_TICKET',message:'انتهت صلاحية الرابط. أعد تحميل الصفحة.'});
  if (binding.handoffRejected) return response.status(403).setHeader('Cache-Control', 'private, no-store').json({ code:'DETAILS_HANDOFF_REJECTED' });
  if (!deviceAllowed) {
    if (request.method === 'POST') await Promise.allSettled([
        db('mail_security_events', { method: 'POST', body: JSON.stringify({ provider_message_id: `compensation-device-${randomUUID()}`, event_type: 'compensation_wrong_device', suspected_order_id: order.id, attribution_basis: 'unverified_device_attempt' }) }),
      ]);
    return bindingError(response, order, binding.code);
  }
  if(decisionOnly){
    const found=await db('compensation_requests?select=decision_reason&order_id=eq.'+encodeURIComponent(order.id)+'&reason=eq.signed_out&status=eq.rejected&order_blocked_at=not.is.null&order=order_blocked_at.desc&limit=1');
    const [decision]=found.ok?await found.json():[];
    if(decision)return response.status(200).setHeader('Cache-Control','private, no-store').json({orderBlocked:true,rejectionReason:decision.decision_reason});
    sendAdministrativeOrderBlock(response,order);return;
  }
  const { paid, subscriptionActive, warrantyActive, hasViolation, eligible, reason: eligibilityReason, errorCode } = compensationEligibility(order);
  if (request.method === 'POST' && (!subscriptionActive || !warrantyActive)) return response.status(403).json({
    message: 'عذرًا، لا يمكن إصدار تعويض فوري لأن مدة الاشتراك الأساسية أو الضمان قد انتهت.',
    code: 'WARRANTY_EXPIRED',
    expiresAt: order.expires_at || null,
    warrantyExpiresAt: order.warranty_expires_at || null,
    renewalUrl: order.renewal_url || null,
  });
  const previousResult = await db(`compensation_requests?select=id,status,review_mode,customer_note,decision_reason,created_at,reviewed_at&order_id=eq.${encodeURIComponent(order.id)}&ticket_category=${order.service_type==='crunchyroll'&&invitation!==undefined?'eq.otp_device_reset':'eq.compensation'}&device_mismatch_blocked=eq.false&order=created_at.desc&limit=1`);
  if(!previousResult.ok)return response.status(503).json({message:'تعذّر التحقق من الطلبات السابقة.'});
  const [previousRequest] = await previousResult.json();
  if (request.method === 'GET') {
    return response.status(200).setHeader('Cache-Control', 'private, no-store').json({
      ticket:signTicket(order.id,proof),evidence_nonce:signTicket(order.id,proof,'evidence'),eligible,
      errorCode,
      ineligibleReason: eligibilityReason,
      order: {
        orderNumber: order.order_number,
        productName: order.product_name || 'اشتراك رقمي',
        serviceType: order.service_type || null,
        expiresAt: order.expires_at || null,
        warrantyExpiresAt: order.warranty_expires_at || null,
        renewalUrl: order.renewal_url || null,
        warrantyDaysRemaining: warrantyActive ? Math.max(1, Math.ceil((new Date(order.warranty_expires_at) - Date.now()) / 86400000)) : 0,
      },
      previousRequest: previousRequest ? { status: previousRequest.status, reviewMode: previousRequest.review_mode, reason: previousRequest.decision_reason || null, createdAt: previousRequest.created_at, reviewedAt: previousRequest.reviewed_at } : null,
    });
  }
  if (!paid) return response.status(403).json({ message: 'الطلب غير مدفوع أو لم يكتمل بعد.' });
  if (!subscriptionActive) return response.status(403).json({ message: 'انتهت مدة الاشتراك الأساسية لهذا الطلب.', code: 'WARRANTY_EXPIRED' });
  if (!warrantyActive) return response.status(403).json({ message: 'انتهت مدة الضمان أو أن المنتج غير مشمول بالضمان.' });
  if (hasViolation) return response.status(403).json({ message: 'الطلب غير مؤهل لوجود مخالفة أمنية مؤكدة مسجّلة عليه.' });
  if (previousRequest && ['submitted', 'approved'].includes(previousRequest.status)) return response.status(409).json({ message: previousRequest.status === 'approved' ? 'تم تعويض هذا الطلب سابقًا.' : 'يوجد طلب تعويض قيد المراجعة لهذا الطلب بالفعل.' });
  const reason = String(request.body?.reason || '');
  if (!['password_changed', 'account_not_working', 'signed_out', 'verification_code', 'other'].includes(reason)) return response.status(400).json({ message: 'اختر سبب المشكلة.' });
  const device=clean(request.body?.device_model,81);
  const category=request.body?.device_category;
  const requiresLogout=reason==='signed_out'&&order.service_type==='crunchyroll';
  if((invitation!==undefined&&reason!=='signed_out')||(requiresLogout&&
    (!['apple','android','console','tv','windows','linux','chromeos','other'].includes(category)||device.length<3||device.length>80)))
    return response.status(400).json({message:'اختر فئة جهازك وأدخل الطراز والإصدار.'});
  if(requiresLogout&&request.body.logoutDeclaration!==logoutDeclarationVersion)
    return response.status(400).json({message:logoutDeclarationRequired});
  const declaration=requiresLogout?'الجهاز المصرّح به (غير موثّق): '+category+' / '+device:'';
  const note=[requiresLogout?logoutDeclarationNote:'',declaration,String(request.body?.note||'').trim().slice(0,1000)].filter(Boolean).join(' — ')||null;
  const evidence = String(request.body?.evidenceImage || '');
  const match = evidence.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!match) return response.status(400).json({ message: 'أرفق لقطة شاشة بصيغة PNG أو JPG أو WEBP.' });
  const imageBytes = Buffer.from(match[2], 'base64');
  if (!imageBytes.length || imageBytes.length > 5 * 1024 * 1024) return response.status(400).json({ message: 'حجم صورة الإثبات يجب ألا يتجاوز 5MB.' });
  const magicOk = match[1] === 'image/png' ? imageBytes.subarray(0,8).toString('hex') === '89504e470d0a1a0a'
    : match[1] === 'image/jpeg' ? imageBytes[0] === 0xff && imageBytes[1] === 0xd8
    : imageBytes.subarray(0,4).toString() === 'RIFF' && imageBytes.subarray(8,12).toString() === 'WEBP';
  if (!magicOk) return response.status(400).json({ message: 'ملف الإثبات لا يطابق صيغة الصورة المحددة.' });
  const evidenceHash = createHash('sha256').update(imageBytes).digest('hex');
  const [ordersResult, requestsResult, devicesResult] = await Promise.all([
    db(`orders?select=id,customer_phone,customer_email,reminder_email,security_strikes,customers(name)&store_id=eq.${encodeURIComponent(order.store_id)}&limit=1000`),
    db('compensation_requests?select=order_id,status,review_mode&limit=2000'),
    db('device_access_events?select=order_id,physical_core_hash&limit=5000'),
  ]);
  if (!ordersResult.ok || !requestsResult.ok || !devicesResult.ok) return response.status(502).json({ message: 'تعذر فحص سجل النزاهة التراكمي.' });
  const orders = await ordersResult.json(), requests = await requestsResult.json(), deviceEvents = await devicesResult.json();
  const phash=await evidencePhash(imageBytes);
  if(!phash)return response.status(400).json({code:'INVALID_PROOF_IMAGE'});
  const reputation = reputationForOrder(order.id, orders, requests, deviceEvents);
  const createdResult = await db('compensation_requests', { method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify({
    order_id: order.id, reason, customer_note: note,raw_device_name:declaration?device:null,
    review_mode:'manual_review', evidence_image_phash:phash,evidence_nonce:request.body.evidence_nonce.split('.')[1],
    status: 'submitted', strikes_at_request: Number(order.security_strikes || 0),
    cumulative_strikes: reputation.cumulative_strikes,
    cumulative_orders: reputation.total_orders,
    cumulative_compensations: reputation.cumulative_compensations,
    reputation_badge: reputation.badge, evidence_image_url:evidence, evidence_image_hash:evidenceHash, customer_email:String(request.body?.email || order.reminder_email || order.customer_email || '').trim().toLowerCase().slice(0,254) || null,
  }) });
  if(!createdResult.ok)return response.status(createdResult.status===409?409:502).json({message:'تعذّر تسجيل الطلب أو سبق إرساله.'});
  const [created]=await createdResult.json();
  return response.status(202).json({ok:true,status:'manual_review',referenceId:created.id,duplicateEvidence:created.decision_reason==='duplicate_evidence',decision_reason:created.decision_reason,
    message:'تم استلام الإثبات للمراجعة اليدوية.',reputation});
}
