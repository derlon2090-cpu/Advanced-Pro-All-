import {seatUpdates,seatViewFields,takeSeatView} from '../../lib/seat-updates.js';
import { protectJson } from '../../lib/proof-redaction.js';
import { orderReport } from '../../lib/proof-report.js';
import { observed, sessionProof, signTicket, checkTicket, normalizeDevice, clean } from '../../lib/session-proof.js';
import { signedOrderBinding } from '../../lib/device-binding.js';
﻿import { claimReward } from '../../lib/invite-reward.js';
import { engagement, reviewInput } from '../../lib/order-engagement.js';
import { inspectBinding } from '../../lib/device-binding.js';
import { isoHandler } from '../../lib/iso-api.js';
import { sallaOrderPhoneCountry } from '../../lib/salla-order-phone.js';
import { crunchyrollCountryStatus, crunchyrollNetwork } from '../../lib/crunchyroll-network.js';
import { normalizeNetworkCountry } from '../../lib/network-country.js';
import { expiryFields, isSubscriptionExpired, sendAdministrativeOrderBlock, sendSubscriptionExpired } from '../../lib/subscription-expiry.js';
import { orderState } from '../../lib/order-state.js';
import { displayOrderNumber } from '../../lib/order-number.js';
import { randomUUID, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import activityHandler from '../../lib/activity-api.js';
import verifyDeviceHandler, { resetDevice, readDna, location as deviceLocation } from '../../lib/verify-device-api.js';
import { sendReminderConfirmation } from '../../lib/renewal-email.js';
import { blockForMaintenance } from '../../lib/maintenance-mode.js';
import { decryptPassword } from '../../lib/account-credentials.js';
import { isCrunchyrollOrder } from '../../lib/service-product.js';
import { profileForAssignment, seatStatus } from '../../lib/crunchyroll-seat.js';
import { transferLink } from '../../lib/transfer-link.js';
import { bindingError, createDeviceBinding, detailsBinding, deviceResetStatus, setBindingCookie } from '../../lib/device-binding.js';
import { gate, otpConsent, sendOtp, vaultPassword, publicOtp, withDeviceComparison, imapPollPlan } from '../../lib/otp-gate.js';
import {waitHint} from '../../lib/otp-diagnostics.js';
import { requestHost } from '../../lib/host-routing.js';
import { resolveLookupTicket } from '../../lib/lookup-ticket.js';
import { takePublicRateLimit, trustedClientIp } from '../../lib/shared-rate-limit.js';
import { handleOrderSessionLogs, recordOrderSessionEvent, requestSessionDetails } from '../../lib/session-log-api.js';
import { disallowedMutationOrigin } from '../../lib/request-origin.js';

const clientIp = request => trustedClientIp(request) || 'unknown';
const allowed = request => takePublicRateLimit({ db:database, request, scope:'track', limit:30,
  windowSeconds:60, subject:String(request.query?.token || request.body?.token || '').slice(0,128) });
const database = (path, options = {}) => {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return fetch(`${url}/rest/v1/${path}`, {
    ...options,
    headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(options.headers || {}) },
  });
};
async function trackLocation(request, order, deviceVerified, streaming) {
  const network = crunchyrollNetwork(request);
  const country = deviceVerified ? network.country : null;
  const registeredCountry = deviceVerified ? normalizeNetworkCountry(order.registered_country_code) : null;
  let sallaMatches = null;
  if (streaming && country && !network.risk) {
    const sallaCountry = await sallaOrderPhoneCountry(order);
    if (sallaCountry) sallaMatches = country === sallaCountry;
  }
  return { country, registeredCountry, matches:country && registeredCountry ? country === registeredCountry : null,
    networkRisk:streaming && network.risk, ...(streaming ? { sallaMatches } : {}) };
}

async function readCrunchyrollViolations(order, deviceVerified) {
  if (!deviceVerified || !isCrunchyrollOrder(order)) return null;
  const count = Math.max(0, Number(order.security_strikes) || 0);
  if (!count) return { count, recent: [] };
  const query = new URLSearchParams({
    select: 'created_at,reason:metadata->>reason',
    entity_type: 'eq.order', entity_id: 'eq.' + order.id,
    action: 'eq.auto_security_strike', order: 'created_at.desc', limit: '10',
  });
  try {
    const response = await database('audit_logs?' + query, { signal: AbortSignal.timeout(2500) });
    const rows = response.ok ? await response.json() : [];
    const recent = rows.map(({ created_at, reason }) => ({
      date: created_at,
      reason: reason === 'DEVICE_MISMATCH' ? 'استخدام جهاز غير معتمد'
        : reason === 'ORDER_ENUMERATION_ATTACK' ? 'محاولات استعلام مخالفة' : 'مخالفة أمنية مسجّلة',
    }));
    return { count, recent };
  } catch { return { count, recent: [] }; }
}
const cleanToken = value => /^[a-zA-Z0-9_-]{16,128}$/.test(String(value || '')) ? String(value) : '';
const deviceSecret = () => process.env.DEVICE_BINDING_SECRET;
const legacyDeviceSecrets = () => [process.env.DEVICE_DNA_SECRET, process.env.ENCRYPTION_KEY].filter(Boolean);
const deviceSession = (request, orderId) => {
  const cookie = String(request.headers.cookie || '').split(';').map(part => part.trim()).find(part => part.startsWith('ap_device='));
  if (!cookie || !deviceSecret()) return false;
  let parts;
  try {parts=decodeURIComponent(cookie.slice(10)).split('.')} catch {return null}
  if (parts.length !== 4 || !/^\d+$/.test(parts[2]) || !/^[a-f0-9]{64}$/.test(parts[3])) return false;
  const [sessionOrderId, physicalHash, expires, supplied] = parts;
  if (sessionOrderId !== orderId || !/^[a-f0-9]{64}$/.test(physicalHash) || Number(expires) <= Math.floor(Date.now() / 1000)) return false;
  const valid = [deviceSecret(), ...legacyDeviceSecrets()].filter(Boolean).some(secret => {
    const expected = createHmac('sha256', secret).update(`${sessionOrderId}.${physicalHash}.${expires}`).digest('hex');
    return supplied.length === expected.length && timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
  });
  return valid ? { physicalHash } : null;
};
const publicUrl = value => {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' ? url.toString() : null;
  } catch { return null; }
};
const portalUrl = value => /^\/[a-zA-Z0-9/_-]*$/.test(String(value || '')) ? String(value) : publicUrl(value);
const maskEmail = value => { const [name, domain] = String(value || '').split('@'); return name && domain ? `${name.slice(0, 1)}***@${domain}` : null; };
const sameOriginWrite = request => {
  const source = String(request.headers?.origin || request.headers?.referer || '');
  const host = requestHost(request);
  if (!source || !host) return false;
  try { return new URL(source).host.toLowerCase() === host; } catch { return false; }
};

export default async function handler(request, response) {
  protectJson(response);
  if(request.query?._route==='submit-otp-reset')return response.status(410).json({code:'ROUTE_REMOVED'});
  const requestId = randomUUID();
  response.setHeader('x-request-id', requestId);
  response.once?.('finish', () => {
    if (response.statusCode >= 500) console.error(JSON.stringify({requestId, step:'order_track', status:response.statusCode}));
  });
  if (request.query?._route === 'vault-reveal') {
    response.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    if (request.method !== 'POST') return response.status(405).json({ code:'METHOD_NOT_ALLOWED' });
  }
  if (disallowedMutationOrigin(request)) return response.status(403).json({ code:'ORIGIN_FORBIDDEN' });
  if (await blockForMaintenance(request, response)) return;
  if (request.query?._route === 'iso') return isoHandler(request, response, database);
  if (request.query?._route === 'activity') return activityHandler(request, response);
  if (request.query?._route === 'verify-device') {
    return verifyDeviceHandler(request, response);
  }
  if (request.query?._route === 'reset-device') return resetDevice(request, response);
  if (request.query?._route === 'update-private-password') return response.status(403).json({code:'OTP_ONLY'});
  if (!['GET', 'POST'].includes(request.method)) return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
  const rate = await allowed(request);
  if (rate === null) return response.status(503).json({ message:'تعذر تشغيل حماية الطلبات مؤقتًا.' });
  if (!rate) return response.status(429).setHeader('Retry-After', '60').json({ message: 'طلبات كثيرة، حاول بعد دقيقة.' });
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return response.status(503).json({ message: 'خدمة الطلبات غير متاحة مؤقتًا.' });
  if (request.method==='GET' && request.query?._route==='invite-store') {
    const settings=await database('system_settings?select=renewal_store_url&singleton=eq.true&limit=1');
    const store=publicUrl(process.env.PUBLIC_STORE_URL || (settings.ok && (await settings.json())[0]?.renewal_store_url)) || 'https://advanced-pro.com/';
    return response.status(200).json({store});
  }
  const presentedToken = String(request.query?.token || request.body?.token || '');
  const ticket = presentedToken.startsWith('lt_');
  const token = ticket ? resolveLookupTicket(request, presentedToken) : cleanToken(presentedToken);
  if (ticket && !token) return response.status(403).setHeader('Cache-Control','private, no-store')
    .json({ code:'LOOKUP_TICKET_EXPIRED', message:'انتهت صلاحية رابط الاستعلام المؤقت. أعد الاستعلام برقم الطلب.' });
  if (!token) return response.status(400).json({ message: 'رابط الطلب غير صالح.' });

  if(request.query?.ticket!==undefined&&['summary','verification'].includes(request.query?.view))
    return response.status(403).json({code:'INVALID_TICKET'});
  if (request.method === 'GET' && request.query?.view === 'summary' && !request.query?._route) {
    const select = 'order_number,reference_id,salla_reference_id,salla_order_id,product_name,service_type,portal_type,status,salla_status,starts_at,expires_at,duration_days,has_warranty,warranty_expires_at,payment_status';
    const query = new URLSearchParams({select,tracking_token:'eq.'+token,limit:'1'});
    const result = await database('orders?' + query);
    if (!result.ok) return response.status(502).json({message:'تعذر تحميل تفاصيل الطلب.'});
    const [row] = await result.json();
    if (!row) return response.status(404).json({message:'لم يتم العثور على الطلب.'});
    if (sendAdministrativeOrderBlock(response,row)) return;
    const {order_number,product_name,service_type,portal_type,status,salla_status,starts_at,expires_at,has_warranty,warranty_expires_at} = row;
    const service_ready = row.payment_status === 'paid' && orderState(row).active &&
      (portal_type !== 'none' || service_type === 'crunchyroll');
    const order = {order_number:displayOrderNumber(row),product_name,service_type,portal_type,service_ready,
      can_bind_device:true,status,salla_status,starts_at,expires_at,
      has_warranty,warranty_expires_at,duration_days:row.duration_days};
    if (isSubscriptionExpired(row)) return sendSubscriptionExpired(response,row,database);
    if (!orderState(row).active) order.starts_at = order.expires_at = order.warranty_expires_at = null;
    return response.status(200).setHeader('Cache-Control','private, no-store').json({generalDetails:true,order});
  }

  if (request.method === 'GET' && request.query?.view === 'verification') {
    const query = new URLSearchParams({ select: 'id,order_number,reference_id,salla_reference_id,salla_order_id,service_type,salla_status,' + expiryFields, tracking_token: 'eq.' + token, limit: '1' });
    const result = await database('orders?' + query);
    if (!result.ok) return response.status(502).json({ message: 'تعذر تحميل بيانات الطلب.' });
    const [order] = await result.json();
    if (!order) return response.status(404).json({ message: 'لم يتم العثور على الطلب.' });
    if (sendAdministrativeOrderBlock(response, order)) return;
    if (isSubscriptionExpired(order)) return sendSubscriptionExpired(response, order, database);
    const { product_name, service_type } = order;
    return response.status(200).setHeader('Cache-Control', 'private, no-store').json({ order: { order_number:displayOrderNumber(order), product_name, service_type } });
  }

  const legacySelect = 'id,order_number,reference_id,salla_reference_id,product_name,product_auth_mode,service_type,portal_type,salla_status,status,created_at,duration_days,starts_at,expires_at,has_warranty,warranty_days,warranty_expires_at,acknowledgment_text,acknowledged_at,tracking_token,customer_email,reminder_email,reminder_subscribed_at,renewal_url,renewal_discount_code,security_strikes,locked_device_name,locked_device_fingerprint_hash,customers(name),account_assignments(email_accounts(mailbox_alias,auth_mode,service_type,account_mode,credential_scope,encrypted_connection))';
  const baseSelect = legacySelect.replace('security_strikes,','security_strikes,cooldown_until,vault_frozen,otp_reason,').replace('locked_device_fingerprint_hash,','locked_device_fingerprint_hash,device_bind_token_hash,locked_browser_fingerprint_hash,locked_browser_family,locked_os_name,registered_country_code,');
  const referralSelect = baseSelect.replace('tracking_token,','tracking_token,referral_code,referral_coupon_unlocked_at,referral_assigned_coupon,');
  const select = referralSelect.replace('tracking_token,','tracking_token,is_profile_renewal,customer_device_resets_used,payment_status,customer_phone,salla_order_id,bound_stream_device_type,bound_stream_device_name,bound_stream_device_fingerprint,customer_screen_swaps_used,crunchyroll_approval_consumed_at,crunchyroll_approval_count,tv_reset_count,primary_login_used,').replace('customers(name)', 'customers(name,email)').replace('account_assignments(email_accounts(', 'account_assignments(id,email_account_id,released_at,profile_number,status,customer_expires_at,email_accounts(crunchyroll_profiles,');
  const choiceFields = ',proof_verdict,declared_device_normalized,device_locked_at,crunchyroll_locked_device_type,crunchyroll_locked_device_label,crunchyroll_device_permanently_locked';
  // Opening the vault or explicitly refreshing a receipt only restores DB state.
  const restore=request.query?._route==='restore-otp';
  const viewOnly=restore&&request.method==='POST'&&request.body?.view_only===true;
  const viewFields=viewOnly?seatViewFields:'';
  const polling=restore||['poll-otp','status-otp'].includes(request.query?._route);
  const fields=polling ? select.replace('crunchyroll_profiles,mailbox_alias,','imap_last_checked_at,')
    .replace(',credential_scope,encrypted_connection','') : select;
  const params = new URLSearchParams({ select:fields + choiceFields + viewFields, tracking_token:'eq.' + token, limit:'1' });
  // The two modes contain only browser policy flags. Read them alongside the
  // order on polls, and let otp_gate validate consent against the live policy.
  const [orderResponse,pollTiers]=await Promise.all([
    database('orders?'+params),
    polling&&!viewOnly ? database('otp_policy?select=account_mode,allow_browser_login')
      .then(r=>r.ok?r.json():[]).catch(()=>[]) : null
  ]);
  let foundResponse=orderResponse;
  if (!foundResponse.ok && (await foundResponse.json().catch(() => ({}))).code === '42703') {
    params.set('select', select);
    foundResponse = await database('orders?' + params);
  }
  if (!foundResponse.ok) return response.status(502).json({ message: 'تعذر تحميل بيانات الطلب.' });
  const [order] = await foundResponse.json();
  if (!order) return response.status(404).json({ message: 'لم يتم العثور على الطلب.' });
  const readyForSeat=viewOnly?takeSeatView(order):null;
  order.order_number = displayOrderNumber(order) || String(order.order_number || '').match(/^manual:(0+)$/i)?.[1] || '';
  if (sendAdministrativeOrderBlock(response, order)) return;
  if (isSubscriptionExpired(order)) return sendSubscriptionExpired(response, order, database);
  const strictBinding = detailsBinding(request, response, order), verifiedSession = strictBinding.legacy ? deviceSession(request, order.id) : strictBinding.ok && !strictBinding.unbound ? { physicalHash: order.locked_device_fingerprint_hash } : null;
  let deviceVerified = Boolean(verifiedSession);
  const context=observed(request);
  const physical=verifiedSession?.physicalHash || (deviceVerified && order.device_bind_token_hash);
  const proofHash=sessionProof(order,physical);
  const fingerprint=signedOrderBinding(request,order.id)||deviceSession(request,order.id)?.physicalHash;
  if(request.method==='GET' && fingerprint && order.proof_verdict){
    const logged=await database('rpc/proof_track',{method:'POST',body:JSON.stringify({oid:order.id,fp:fingerprint})});
    if(!logged.ok)return response.status(503).json({code:'PROOF_UNAVAILABLE'});
  }
  const review=request.query?.ticket??request.body?.ticket;
  if(review!==undefined && !checkTicket(review,order.id,proofHash))return response.status(403).json({code:'INVALID_TICKET'});
  if(request.query?._route==='order-proof'){
    if(request.method!=='POST'||!deviceVerified||!sameOriginWrite(request)||!checkTicket(review,order.id,proofHash))
      return response.status(403).json({code:'INVALID_TICKET'});
    return orderReport(database,order.id,response,proofHash);
  }
  const challenges=()=>({ticket:signTicket(order.id,proofHash),evidence_nonce:signTicket(order.id,proofHash,'evidence')});
  if(request.query?._route==='proof-challenge'){
    if(!proofHash||request.method!=='POST'||!deviceVerified||!sameOriginWrite(request))return response.status(403).json({code:'DEVICE_MISMATCH'});
    return response.status(200).json(challenges());
  }
  const publicProof=deviceVerified?{location:context.location,observed_context:context.observed_context,verdict:order.proof_verdict||'UNVERIFIED',
    declared_device_normalized:order.declared_device_normalized,...challenges()}:null;
  const conflict=order.proof_verdict==='CONFLICT';
  delete order.proof_verdict;
  delete order.declared_device_normalized;

  if (strictBinding.handoffRejected) return response.status(403).setHeader('Cache-Control', 'private, no-store').json({ code:'DETAILS_HANDOFF_REJECTED' });
  if (request.method === 'POST' && !deviceVerified && request.query?._route !== 'vault-reveal') {
    if (polling||['request-otp','cancel-otp','verify-otp-device','correct-platform-otp'].includes(request.query?._route)) return response.status(403).json({status:'locked',code:'VAULT_OR_DEVICE_NOT_VERIFIED'});
    return bindingError(response, order, strictBinding.code);
  }
  if (request.method === 'POST' && !sameOriginWrite(request)) return response.status(403).json({ message: 'طلب غير مسموح.' });
  if (request.method==='POST' && request.body?.action==='transfer_link') {
    const reset = deviceResetStatus(order);
    if (order.primary_login_used || !deviceVerified || !reset.available || reset.used || !order.device_bind_token_hash || !order.customer_phone)
      return response.status(403).json({message:'نقل الجهاز غير متاح لهذا الطلب.'});
    const ticket = transferLink(order);
    if (!ticket) return response.status(503).json({message:'تعذّر إنشاء الرابط الآن.'});
    return response.status(200).setHeader('Cache-Control','private, no-store').json({ ticket });
  }
  if (request.method==='POST' && ['claim_reward','reward_status'].includes(request.body?.action) && (!request.query?._route || request.query._route==='invite-claim'))
    return claimReward(database,request,response,order);
  if (request.query?._route === 'session-logs' || request.query?._route === 'session-log-flag') {
    if (!deviceVerified) return bindingError(response, order, strictBinding.code);
    if (request.query?.orderId && request.query.orderId !== order.id) return response.status(404).json({ message: 'الطلب غير موجود.' });
    return handleOrderSessionLogs(request, response, database, order);
  }

  const assignments = Array.isArray(order.account_assignments) ? order.account_assignments : order.account_assignments ? [order.account_assignments] : [];
  const unreleased = assignments.filter(item => !item.released_at);
  const crunchyroll = isCrunchyrollOrder(order) || order.service_type==='crunchyroll';
  // The mail gate binds a single current seat. Never guess between two live links.
  const seats = crunchyroll ? unreleased.filter(item => !['expired','revoked'].includes(item.status)
    && (!item.customer_expires_at || Date.parse(item.customer_expires_at)>Date.now())) : unreleased;
  const assignment = crunchyroll && seats.length!==1 ? undefined : seats[0];
  const assignedAccountRaw=assignment?.email_accounts;
  const assignedAccount=Array.isArray(assignedAccountRaw)?assignedAccountRaw[0]:assignedAccountRaw;
  const accountMode=assignedAccount?.account_mode==='private'?'private':'shared';
  const streaming = crunchyroll || assignedAccount?.service_type==='crunchyroll';
  const otp = streaming || assignedAccount?.auth_mode==='otp' || order.auth_mode==='otp' || order.product_auth_mode==='otp';
  delete order.product_auth_mode;
  if(otp){delete order.password;delete order.account_password;}
  const action=restore?'poll-otp':request.query?._route;
  const cooldownActive = Boolean(order.cooldown_until && new Date(order.cooldown_until) > new Date());
  const state = orderState(order);
  if(viewOnly){
    // Read-only projection. Never poll the gate here: another tab may already
    // have a live window and a poll can consume a delivery. The real request
    // still goes through the normal device, consent, proof and quota checks.
    const valid=streaming&&deviceVerified&&proofHash&&state.active&&!cooldownActive&&!order.vault_frozen&&!conflict&&
      order.payment_status==='paid'&&order.bound_stream_device_type&&order.device_bind_token_hash&&assignment?.email_account_id&&
      crunchyrollCountryStatus(crunchyrollNetwork(request),order.registered_country_code)==='matched';
    return response.status(200).setHeader('Cache-Control','private, no-store').json({
      status:valid&&readyForSeat(assignment.email_account_id)?'ready_primary':'unchanged'
    });
  }
  let consent;
  if (streaming && request.query?.view!=='banner-location') {
    let tier=pollTiers?.find(row=>row.account_mode===accountMode);
    if(!polling){
      const policy=await database('otp_policy?select=allow_browser_login&account_mode=eq.'+accountMode);
      [tier]=policy.ok?await policy.json():[];
    }
    if (!tier) return sendOtp(response,{status:'unavailable'});
    consent=otpConsent(tier.allow_browser_login);
    order.otp_consent=consent;
    if(order.vault_frozen) order.vault_message=publicOtp({status:'frozen',reason:order.otp_reason}).message;
  }
  delete order.otp_reason;
  order.auth_mode=otp?'otp':'password';
  if (request.method === 'GET' && request.query?.view === 'banner-location') {
    if (!streaming || !deviceVerified) return bindingError(response, order, strictBinding.code);
    return response.status(200).setHeader('Cache-Control','private, no-store')
      .json(await trackLocation(request, order, true, true));
  }
  let reauthActive = !streaming, reauthExpiresAt = null;
  if (streaming && order.bound_stream_device_type && assignment?.email_account_id && deviceVerified && String(request.headers['x-reauth-window'] || '') === '1') {
    const active = await database(`service_reauth_sessions?select=id,expires_at&order_id=eq.${encodeURIComponent(order.id)}&email_account_id=eq.${encodeURIComponent(assignment.email_account_id)}&service_type=eq.crunchyroll&expires_at=gt.${encodeURIComponent(new Date().toISOString())}&closed_at=is.null&order=started_at.desc&limit=1`);
    const [session] = active.ok ? await active.json() : [];
    reauthActive = Boolean(session);
    reauthExpiresAt = session?.expires_at || null;
  }
  if (['request-otp','poll-otp','status-otp','cancel-otp','verify-otp-device','correct-platform-otp'].includes(action)) {
    if (request.method!=='POST'|| !streaming || !deviceVerified || !state.active || cooldownActive ||
      !assignment?.email_account_id || crunchyrollCountryStatus(crunchyrollNetwork(request),order.registered_country_code)!=='matched')
      return response.status(403).json({status:'locked',code:'VAULT_OR_DEVICE_NOT_VERIFIED'});
    if (action!=='verify-otp-device' && !order.bound_stream_device_type) return response.status(403).json({status:'locked',code:'VAULT_OR_DEVICE_NOT_VERIFIED'});
    const session={...consent,binding:order.device_bind_token_hash,session_proof_hash:proofHash};
    const androidCorrection=async apply=>{
      if(order.bound_stream_device_type!=='linux'||!proofHash||!strictBinding.ok||strictBinding.needsAnchor||
        !['linux','android'].includes(context.observed_family)||requestHost(request)!=='anime.advpro.app')return 'unavailable';
      try{
        const reply=await database('rpc/customer_correct_android_platform',{method:'POST',signal:AbortSignal.timeout(3500),
          body:JSON.stringify({p_order:order.id,p_account:assignment.email_account_id,p_binding:session.binding,
            p_proof:proofHash,p_country:context.country,p_observed:context.observed_family,p_apply:apply})});
        return reply.ok?await reply.json():'error';
      }catch{return 'error'}
    };
    if(action==='correct-platform-otp'){
      if(request.body?.confirm_android!==true || Object.keys(request.body).length!==1)
        return response.status(400).json({status:'confirmation_required'});
      const result=await androidCorrection(true);
      if(result==='corrected')return response.status(200).json({status:'corrected'});
      if(result==='error')return response.status(503).json({status:'unavailable'});
      return response.status(409).json({status:result==='check_android'?'check_android':'ineligible'});
    }
    if(action==='verify-otp-device'){
      if(!request.body?.device_category)return response.status(403).json({status:'locked'});
      if(order.device_locked_at)return response.status(409).json({decision_reason:'device_declaration_locked'});
      const category=request.body?.device_category,raw=clean(request.body?.device_label,81);
      const current=request.body?.mode==='current' && context.observed_family===category;
      if(category==='linux' && request.body?.mode==='current' && request.body?.final_confirmed!==true)
        return response.status(400).json({message:'حدّث الصفحة وحدّد نظام تطبيق المشاهدة قبل اعتماد Linux.'});
      if(!['apple','android','console','chromeos','tv','linux','windows'].includes(category)||raw.length<3||raw.length>80)
        return response.status(400).json({message:'حدّد الفئة واكتب الطراز والإصدار من 3 إلى 80 حرفًا.'});
      const purpose=name=>'model:'+createHash('sha256').update(JSON.stringify([category,raw,name])).digest('hex');
      const supplied=clean(request.body?.normalized);
      const reviewed=checkTicket(request.body?.preview_ticket,order.id,proofHash,purpose(supplied));
      const androidChoice=category==='android' && raw==='Android';
      const normalized=current||androidChoice?raw:reviewed?supplied:await normalizeDevice(raw);
      if(request.body?.preview===true)return response.status(200).json({normalized,preview_ticket:signTicket(order.id,proofHash,purpose(normalized))});
      if(!current && (request.body?.final_confirmed!==true || normalized!==request.body?.normalized))
        return response.status(400).json({message:'راجع اسم الجهاز وأكّد اختياره النهائي.'});
      const result=await gate(database,'verify_device',assignment.email_account_id,order.id,{
        ...session,device_category:category,device_label:normalized,declared_device_raw:raw});
      if(result.decision_reason==='device_declaration_locked')return response.status(409).json(result);
      return sendOtp(response,result);
    }
    if(action==='cancel-otp'){
      const start=request.body?.window_started_at;
      if(typeof start!=='string'||!Number.isFinite(Date.parse(start)))return response.status(400).json({status:'invalid_window'});
      return sendOtp(response,await gate(database,'cancel',assignment.email_account_id,order.id,
        {...session,window_started_at:start}));
    }
    // Restore the persisted state first. A slow mailbox must not delay a confirmed login.
    const pollWindow=async()=>{
      const statusOnly=action==='status-otp';
      const poll=()=>gate(database,statusOnly?'status':'poll',assignment.email_account_id,order.id,
        {...session,device_category:request.body?.device_category});
      const current=await poll();
      if(restore || statusOnly)return current;
      const plan=imapPollPlan(current,assignedAccount?.imap_last_checked_at);
      if(!plan)return current;
      if(plan.throttled)return {...current,sync_throttled:true};
      // This snapshot is only a fast path. Supabase atomically rechecks both conditions.
      const {syncAccountImapIfDue}=await import('../../lib/gmail-imap.js');
      const sync=await syncAccountImapIfDue(database,assignment.email_account_id,{
        orderId:order.id,start:current.window_started_at,now:current.server_now,observed:context.observed_family,
        cooldown:plan.interval
      });
      if(sync.reason==='throttled')return {...current,sync_throttled:true};
      if(sync.reason==='concurrent_skip')return poll();
      // Re-read after a mailbox scan, including rejected messages or a concurrent webhook.
      const latest=sync.synced ? await poll() : current;
      if(latest.status==='waiting'&&!latest.code&&latest.window_started_at===current.window_started_at){
        const hint=await waitHint(database,sync,{accountId:assignment.email_account_id,orderId:order.id,serverNow:latest.server_now});
        if(hint)latest.code=hint;
      }
      return latest;
    };
    if(action==='poll-otp'||action==='status-otp'){
      const result=await pollWindow();
      const display=await withDeviceComparison(database,result,order,assignment.email_account_id,session);
      if(order.bound_stream_device_type==='linux'&&['ready_primary','expired_retryable','expired_cooldown','blocked_device_mismatch','device_mismatch_otp'].includes(result.status)){
        const eligibility=await androidCorrection(false);
        if(['available','check_android'].includes(eligibility))display.android_correction=eligibility;
      }
      return sendOtp(response,display);
    }
    return sendOtp(response,await gate(database,'request',assignment.email_account_id,order.id,
      {...session,...context}));
  }
  const credentialsPrepared = () => Boolean(!order.vault_frozen && state.active && assignedAccount &&
    !['expired','revoked'].includes(assignment?.status) &&
    Date.parse(assignment?.customer_expires_at || order.expires_at) > Date.now() && !cooldownActive &&
    (!streaming || (order.payment_status === 'paid' && !['failed','suspended_security'].includes(order.status))));
  const canRevealCredentials = () => credentialsPrepared() && deviceVerified;
  if (isSubscriptionExpired(order)) return sendSubscriptionExpired(response, order, database);
  const connection = assignedAccount?.encrypted_connection || {};
  const profileNameValue = value => typeof value === 'string' ? value.slice(0, 160) : decryptPassword(value);
  const profile = streaming ? profileForAssignment(assignment, assignedAccount) : null;
  const credentials = () => canRevealCredentials() ? {
    account_email: assignedAccount?.mailbox_alias || null,
    ...vaultPassword(otp,connection),
    profile_name: profile ? String(profile.name) : streaming ? null : profileNameValue(connection.profile_name || connection.profileName),
    profile_pin: profile ? String(profile.pin) : streaming ? null : decryptPassword(connection.profile_pin || connection.profilePin),
  } : { account_email: null, ...(!otp && {account_password:null}), profile_name: null, profile_pin: null };
  if (request.method === 'GET' && request.query?.view === 'credentials') {
    if (!deviceVerified) return bindingError(response, order);
    return response.status(403).setHeader('Cache-Control', 'private, no-store').json({ code:'PHONE_LAST4_REQUIRED', message:'ط£ط¯ط®ظ„ ط¢ط®ط± 4 ط£ط±ظ‚ط§ظ… ظ…ظ† ط±ظ‚ظ… ط§ظ„ط¬ظˆط§ظ„ ط§ظ„ظ…ط³ط¬ظ„ ظ„ط¹ط±ط¶ ط¨ظٹط§ظ†ط§طھ ط§ظ„ط¯ط®ظˆظ„.' });
  }
  if (request.method === 'POST' && request.query?._route === 'vault-reveal') {
    if (streaming && process.env.VERCEL_ENV === 'production' && requestHost(request) !== 'anime.advpro.app')
      return response.status(403).json({ code:'PORTAL_HOST_MISMATCH' });
    if (!deviceVerified && order.device_bind_token_hash) return bindingError(response, order);
    if (streaming && (request.body?.accepted!==true || request.body.consent_version!==consent.consent_version ||
      request.body.consent_text_hash!==consent.consent_text_hash)) return response.status(403).json({
        status:'consent_required',otp_consent:consent,message:'راجع الإقرار الحالي ووافق عليه لفتح الخزنة.'
      });
    if (order.vault_frozen) return response.status(403).json({message:order.vault_message});
    const phoneLast4 = String(request.body?.phoneLast4 || '').replace(/[ظ -ظ©غ°-غ¹]/g, digit => String(digit.charCodeAt(0) % 16)).replace(/\D/g, '');
    if (!/^[0-9]{4}$/.test(phoneLast4)) return response.status(400).json({ code:'PHONE_LAST4_REQUIRED', message:'ط£ط¯ط®ظ„ ط¢ط®ط± 4 ط£ط±ظ‚ط§ظ… ظ…ظ† ط±ظ‚ظ… ط§ظ„ط¬ظˆط§ظ„ ط§ظ„ظ…ط³ط¬ظ„ ظپظٹ ط§ظ„ط·ظ„ط¨.' });
    let firstClaimVerified = false;
    if (!deviceVerified) {
      const dna = readDna(request);
      if (!dna) return response.status(400).json({ code:'DEVICE_PROOF_REQUIRED', message:'تعذر قراءة بيانات الجهاز. أعد فتح صفحة الطلب.' });
      const geo = deviceLocation(request);
      if (streaming && !geo.country) return response.status(403).json({ code:'GEO_COUNTRY_UNAVAILABLE', message:'تعذر تأكيد دولة الاتصال.' });
      const binding = createDeviceBinding(request, order.id);
      const claim = await database('rpc/claim_order_first_device', { method:'POST', body:JSON.stringify({
        p_order_id:order.id, p_tracking_token:token, p_phone_last4:phoneLast4,
        p_device:{ token_hash:binding.tokenHash, physical_hash:dna.physicalCoreDna, browser_hash:dna.browserDna,
          name:dna.deviceName, signals:dna.physicalSignals, browser_family:dna.detailed.browser,
          os:dna.detailed.os || dna.detailed.deviceType, city_hash:geo.cityHash, city_name:geo.cityName, country:geo.country || null },
      }) }).catch(() => null);
      if (!claim?.ok) return response.status(503).json({ code:'TEMP_UNAVAILABLE', message:'تعذر توثيق الجهاز حاليًا.' });
      const result = await claim.json().catch(() => null);
      if (result?.code === 'PHONE_LAST4_LOCKED') return response.status(423).json({ code:'PHONE_LAST4_LOCKED', message:'تم قفل التحقق لهذا الطلب. تواصل مع الإدارة.' });
      if (result?.code === 'PHONE_LAST4_INVALID') return response.status(401).json({ code:'PHONE_LAST4_INVALID', attemptsRemaining:result.attempts_remaining, message:'الأرقام المدخلة لا تطابق رقم الجوال المسجل في سلة.' });
      if (result?.code !== 'OK') return response.status(409).json({ code:result?.code || 'TEMP_UNAVAILABLE', message:'تعذر توثيق الجهاز. أعد المحاولة.' });
      setBindingCookie(request, response, binding);
      response.setHeader('x-device-bind-anchor',binding.rawToken);
      order.device_bind_token_hash = binding.tokenHash;
      order.locked_device_fingerprint_hash = dna.physicalCoreDna;
      order.registered_country_code = geo.country;
      deviceVerified = true;
      firstClaimVerified = true;
    }
    if (streaming) {
      const location = crunchyrollCountryStatus(crunchyrollNetwork(request), order.registered_country_code);
      if (location === 'unavailable') {
        return response.status(403).json({ code:'GEO_COUNTRY_UNAVAILABLE', message:'تعذّر تأكيد دولة الاتصال أو الدولة المسجّلة للطلب. أعد المحاولة من اتصالك المعتاد.' });
      }
      if (location === 'mismatch') {
        return response.status(403).json({ code:'GEO_COUNTRY_MISMATCH', message:'افتح الخزنة من دولة الجهاز الموثّق.' });
      }
    }
    const verification = firstClaimVerified ? null : await database(streaming ? 'rpc/verify_crunchyroll_vault_last4' : 'rpc/verify_order_phone_last4', { method:'POST', body:JSON.stringify({ p_order_id:order.id, p_last4:phoneLast4 }) }).catch(() => null);
    if (!firstClaimVerified && !verification?.ok) return response.status(503).json({ message:'طھط¹ط°ط± ط§ظ„طھط­ظ‚ظ‚ ظ…ظ† ط±ظ‚ظ… ط§ظ„ط¬ظˆط§ظ„ ظ…ط¤ظ‚طھظ‹ط§.' });
    const proof = firstClaimVerified ? {status:'verified'} : await verification.json().catch(() => null);
    if (proof?.status === 'locked') {
      return response.status(423).json({ code:'PHONE_LAST4_LOCKED', message:'طھظ… ظ‚ظپظ„ ط§ظ„طھط­ظ‚ظ‚ ظ„ظ‡ط°ط§ ط§ظ„ط·ظ„ط¨ ط¨ط¹ط¯ 3 ظ…ط­ط§ظˆظ„ط§طھ ط®ط§ط·ط¦ط©. طھظˆط§طµظ„ ظ…ط¹ ط§ظ„ط¥ط¯ط§ط±ط©.' });
    }
    if (proof?.status === 'unavailable') return response.status(409).json({ code:'PHONE_LAST4_UNAVAILABLE', message:'ظ„ط§ ظٹظˆط¬ط¯ ط±ظ‚ظ… ط¬ظˆط§ظ„ طµط§ظ„ط­ ظ…ط³ط¬ظ„ ظ„ظ‡ط°ط§ ط§ظ„ط·ظ„ط¨. طھظˆط§طµظ„ ظ…ط¹ ط§ظ„ط¯ط¹ظ….' });
    if (proof?.status !== 'verified') return response.status(401).json({ code:'PHONE_LAST4_INVALID', attemptsRemaining:Math.max(0, Number(proof?.attempts_remaining) || 0), message:'ط§ظ„ط£ط±ظ‚ط§ظ… ط§ظ„ظ…ط¯ط®ظ„ط© ظ„ط§ طھط·ط§ط¨ظ‚ ط±ظ‚ظ… ط§ظ„ط¬ظˆط§ظ„ ط§ظ„ظ…ط³ط¬ظ„ ظپظٹ ط³ظ„ط©.' });
    if (!canRevealCredentials()) return response.status(409).json({
      code: assignedAccount ? 'CREDENTIALS_NOT_READY' : 'ORDER_PREPARING',
      message: assignedAccount ? 'ط§ظ„ط­ط³ط§ط¨ ط§ظ„ظ…ط®طµطµ ظ„ظ‡ط°ط§ ط§ظ„ط·ظ„ط¨ ظٹط­طھط§ط¬ طھط¬ظ‡ظٹط² ط¨ظٹط§ظ†ط§طھ ط§ظ„ط¯ط®ظˆظ„. ط­ط§ظˆظ„ ط¨ط¹ط¯ ظ‚ظ„ظٹظ„ ط£ظˆ طھظˆط§طµظ„ ظ…ط¹ ط§ظ„ط¯ط¹ظ….' : 'ظ„ظ… ظٹظڈط®طµظ‘طµ ظ…ظ‚ط¹ط¯ ظ„ظ‡ط°ط§ ط§ظ„ط·ظ„ط¨ ط¨ط¹ط¯. ط£ط¹ط¯ ط§ظ„ط§ط³طھط¹ظ„ط§ظ… ظ„ظٹط­ط§ظˆظ„ ط§ظ„ظ†ط¸ط§ظ… طھط®طµظٹطµ ط­ط³ط§ط¨ ط£ظ… ظ…طھط§ط­.',
    });
    const revealed = credentials();
    if (!revealed.account_email || (!otp && !revealed.account_password)) return response.status(409).json({code:'CREDENTIALS_NOT_READY',message:'ط§ظ„ط­ط³ط§ط¨ ط§ظ„ط£ظ… ط§ظ„ظ…ط®طµطµ ظ„ط§ ظٹط­طھظˆظٹ ط¨ظٹط§ظ†ط§طھ ط¯ط®ظˆظ„ ط¬ط§ظ‡ط²ط©. طھظˆط§طµظ„ ظ…ط¹ ط§ظ„ط¯ط¹ظ… ظ„طھط¬ظ‡ظٹط²ظ‡ط§.'});
    if (streaming) {
      const audit=await gate(database,'consent',assignment.email_account_id,order.id,{
        ...consent, binding:order.device_bind_token_hash,device_binding_hash:order.device_bind_token_hash,
        device_fingerprint:order.locked_device_fingerprint_hash,consent_ip:clientIp(request),consent_type:'vault',
        order_number:order.order_number,country:context.country,city:context.city,observed_context:context.observed_context,
        session_proof_hash:sessionProof(order,order.locked_device_fingerprint_hash||order.device_bind_token_hash),
        browser_ref:createHash('sha256').update('ap_device:'+order.id+':'+order.device_bind_token_hash).digest('hex')
      });
      if(audit.status!=='ok') return sendOtp(response,audit);
      Object.assign(revealed,{updates:seatUpdates(order.id,assignment.id),quota:audit.quota,remaining:audit.remaining,allow_browser_login:audit.allow_browser_login});
    } else {
      const audit = await recordOrderSessionEvent(database, request, order, 'customer_credential_reveal').catch(() => null);
      if (!audit?.ok) return response.status(503).json({ message:'تعذر تسجيل فتح بيانات الحساب. حاول مجددًا.' });
    }
    await engagement(database,request,response,order,{unlock:true}).catch(()=>null);
    const sessionSeconds = streaming && reauthExpiresAt ? Math.max(1, Math.min(60, Math.floor((new Date(reauthExpiresAt) - Date.now()) / 1000))) : 60;
    return response.status(200).setHeader('Cache-Control','no-store, no-cache, must-revalidate, private').json({ ...revealed, auth_mode:order.auth_mode, expiresIn:streaming?300:sessionSeconds });
  }
  const settingsSelect = 'renewal_store_url,salla_review_url,support_whatsapp,crunchyroll_portal_url,chatgpt_portal_url,upsell_enabled,upsell_title,upsell_description,upsell_url,upsell_duration_minutes,referral_coupon_enabled,referral_coupon_target,referral_coupon_code,referral_coupon_discount_label';
  let portalSettingsResponse = await database(`system_settings?select=${settingsSelect}&singleton=eq.true&limit=1`);
  if (!portalSettingsResponse.ok) portalSettingsResponse = await database('system_settings?select=renewal_store_url,salla_review_url,support_whatsapp,upsell_enabled,upsell_title,upsell_description,upsell_url,upsell_duration_minutes&singleton=eq.true&limit=1');
  const portalSettings = portalSettingsResponse.ok ? (await portalSettingsResponse.json())[0] || {} : {};
  if (request.method==='POST' && ['review','invite-claim'].includes(request.query?._route)) {
    if (!inspectBinding(request,order).signed) return response.status(403).json({message:'افتح الطلب من جهازك الموثّق.'});
    if (request.query._route==='invite-claim') {
      const claim=await engagement(database,request,response,order,{manual:true}).catch(()=>null);
      if (!claim || claim.reason==='salla_unavailable') return response.status(422).json({message:'تعذّر التحقق من الدعوة الآن.'});
      return response.status(200).json({message:'تمت مراجعة الدعوة. تُحتسب الدعوات المستوفية للشروط تلقائيًا.'});
    }
    const input=reviewInput(request.body);
    if (!input) return response.status(400).json({message:'اختر عدد النجوم واكتب تعليقًا نصيًا لا يتجاوز 240 حرفًا.'});
    if (!state.active) return response.status(403).json({message:'الطلب غير متاح للتقييم.'});
    const saved=await database('rpc/submit_verified_review',{method:'POST',body:JSON.stringify({
      p_order:order.id,p_binding:order.device_bind_token_hash,...input
    })});
    const result=saved.ok ? await saved.json() : null;
    if (result==='duplicate') return response.status(409).json({message:'سبق أن استلمنا تقييم هذا الطلب.'});
    if (result==='locked') return response.status(403).json({message:'يتاح التقييم بعد 24 ساعة من أول فتح ناجح للخزنة.'});
    if (result!=='saved') return response.status(503).json({message:'تعذر حفظ تقييمك حاليًا. حاول مرة أخرى.'});
    return response.status(201).setHeader('Cache-Control','private, no-store').json({
      submitted:true,rating:input.p_rating,comment:input.p_comment,quick_tags:input.p_tags
    });
  }
  if(request.method==='POST'&&request.query?._route==='review-share'){
    const sharedAt=new Date().toISOString(),saved=await database(`order_reviews?order_id=eq.${encodeURIComponent(order.id)}&rating=gte.4`,{method:'PATCH',headers:{Prefer:'return=minimal'},body:JSON.stringify({salla_shared_at:sharedAt})});
    return saved.ok?response.status(200).json({ok:true,sharedAt}):response.status(404).json({message:'لم يتم العثور على تقييم إيجابي.'});
  }

  if (request.method === 'POST' && request.query?._route === 'reminder-email') {
    if (request.body?.cancel === true) {
      // Null inherits the checkout email. An explicit empty address opts out.
      const saved = await database('orders?id=eq.' + encodeURIComponent(order.id), {
        method:'PATCH', body:JSON.stringify({reminder_email:'',reminder_subscribed_at:null,reminder_consent_ip_hash:null})
      });
      return saved.ok ? response.status(200).json({ok:true}) : response.status(502).json({message:'تعذر إلغاء التذكير.'});
    }
    const email = String(request.body?.email || '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 254) return response.status(400).json({ message: 'أدخل بريدًا إلكترونيًا صالحًا.' });
    const subscribedAt = new Date().toISOString(), consentHash = createHmac('sha256', deviceSecret()).update(clientIp(request)).digest('hex');
    const saved = await database(`orders?id=eq.${encodeURIComponent(order.id)}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ reminder_email: email, reminder_subscribed_at: subscribedAt, reminder_consent_ip_hash: consentHash, updated_at: subscribedAt }) });
    if (!saved.ok) return response.status(502).json({ message: 'تعذر حفظ بريد التذكير.' });
    const customer = Array.isArray(order.customers) ? order.customers[0] : order.customers;
    order.customer_name = customer?.name;order.customer_email = email;order.renewal_store_url = portalSettings.renewal_store_url || null;
    const daysRemaining = order.expires_at ? Math.ceil((new Date(order.expires_at) - Date.now()) / 86400000) : 0;
    try { await sendReminderConfirmation({ order, daysRemaining, baseUrl: process.env.APP_BASE_URL || process.env.PUBLIC_APP_URL || process.env.NEXT_PUBLIC_APP_URL || 'https://advpro.app' }); }
    catch (error) { return response.status(502).json({ saved: true, message: 'تم حفظ البريد، لكن تعذر إرسال رسالة التأكيد حاليًا.' }); }
    return response.status(200).setHeader('Cache-Control', 'private, no-store').json({ ok: true, emailMasked: maskEmail(email), subscribedAt });
  }

  if (request.method === 'POST') return response.status(405).json({ message: 'طلب غير مدعوم.' });

  const accountEmail = null, accountPassword = null, profileName = null, profilePin = null;
  const [reviewResponse, growth, violations] = await Promise.all([
    deviceVerified ? database('order_reviews?select=status,rating,comment&order_id=eq.'+encodeURIComponent(order.id)+'&limit=1') : null,
    deviceVerified ? engagement(database,request,response,order).catch(()=>null) : null,
    readCrunchyrollViolations(order, deviceVerified),
  ]);
  const [existingReview] = reviewResponse?.ok ? await reviewResponse.json() : [];
  const referralCount=growth?.program?.count || 0;
  const remainingMs=growth?.firstUnlock && state.active ? Math.max(0,Date.parse(growth.firstUnlock)+86400000-Date.parse(growth.serverNow)) : null;
  const eligible=remainingMs===0;
  const deviceTransferRemaining = order.customer_device_resets_used === 0 ? 1 : 0;
  if (accountEmail) await database('portal_activity_events', { method: 'POST', body: JSON.stringify({ order_id: order.id, activity_type: 'account_details_viewed', physical_core_hash: verifiedSession.physicalHash }) });
  if (isSubscriptionExpired(order)) return sendSubscriptionExpired(response, order, database);
  const trustedDevice = deviceVerified ? {
    name: String(order.locked_device_name || 'الجهاز الموثّق').replace(/[<>\r\n]/g, '').slice(0, 140),
    os: order.locked_os_name || null,
    sessionRef: createHmac('sha256', key).update(order.id + ':' + (order.device_bind_token_hash || verifiedSession.physicalHash)).digest('hex').slice(0,8).toUpperCase(),
    deviceId: createHmac('sha256', key).update('device:' + order.id + ':' + (order.device_bind_token_hash || verifiedSession.physicalHash)).digest('hex').slice(0,12).toUpperCase(),
    browser: String(order.locked_browser_family || '').replace(/[<>\r\n]/g, '').slice(0, 50) || null,
    fingerprintId: order.locked_device_fingerprint_hash
      ? `#${String(order.locked_device_fingerprint_hash).slice(0, 4).toUpperCase()}â€¦` : null,
    used: 1,
    limit: 1,
    deviceReset: deviceResetStatus(order),
  } : null;
  if (streaming && deviceVerified) {
    order.streaming_seat = seatStatus(order);
    if(assignment&&state.active&&!cooldownActive&&!order.vault_frozen&&proofHash)
      order.streaming_seat.updates=seatUpdates(order.id,assignment.id);
    if(assignment?.email_account_id && order.bound_stream_device_type && state.active && proofHash && !cooldownActive){
      const summary=await gate(database,'status',assignment.email_account_id,order.id,
        {binding:order.device_bind_token_hash,session_proof_hash:proofHash});
      if(summary.report_available||summary.otp_delivered_at||['login_confirmed','code_confirmed_and_logged','confirmation_pending','confirmation_conflict'].includes(summary.status))
        order.streaming_seat.step3=publicOtp(summary);
    }
    order.streaming_seat.available = Boolean(assignedAccount && order.payment_status === 'paid' && !['failed','suspended_security'].includes(order.status));
    order.streaming_seat.tv_reset_used = Number(order.crunchyroll_tv_reset_count || 0);
    order.streaming_seat.locked_device = order.crunchyroll_device_permanently_locked ? {
      type:order.crunchyroll_locked_device_type,
      label:order.crunchyroll_locked_device_label,
      category:order.bound_stream_device_type,
      meta:order.crunchyroll_locked_device_meta || {},
      permanent:true,
    } : null;
  }
  const approvalConsumedAt = order.crunchyroll_approval_consumed_at || null;
  order.approval_once = {
    consumed: Boolean(approvalConsumedAt || Number(order.crunchyroll_approval_count) >= 1),
    consumedAt: approvalConsumedAt,
    expiresAt: approvalConsumedAt ? new Date(new Date(approvalConsumedAt).getTime() + 10 * 60_000).toISOString() : null,
    used: approvalConsumedAt || Number(order.crunchyroll_approval_count) >= 1 ? 1 : 0,
    limit: 1,
    recoveriesUsed: Number(order.crunchyroll_approval_recoveries_used || 0),
  };
  order.geo_status = await trackLocation(request, order, deviceVerified, streaming);
  delete order.reset_login_used;
  delete order.tv_reset_count;
  delete order.crunchyroll_approval_consumed_at;
  delete order.crunchyroll_approval_count;
  delete order.crunchyroll_approval_recoveries_used;
  delete order.crunchyroll_tv_reset_count;
  delete order.crunchyroll_locked_device_type;
  delete order.crunchyroll_locked_device_label;
  delete order.crunchyroll_locked_device_meta;
  delete order.crunchyroll_device_permanently_locked;
  delete order.bound_stream_device_type;
  delete order.bound_stream_device_name;
  delete order.bound_stream_device_fingerprint;
  delete order.customer_screen_swaps_used;
  if (!state.active && !state.expired) order.starts_at = order.expires_at = order.warranty_expires_at = null;
  delete order.id;
  delete order.account_assignments;
  delete order.customers;
  const reminderAddress = order.reminder_email ?? order.customer_email;
  order.reminder_email_masked = deviceVerified ? maskEmail(reminderAddress) : null;
  order.reminder_subscribed = Boolean(reminderAddress);
  delete order.reminder_email;
  delete order.customer_email;
  delete order.customer_phone;
  delete order.salla_order_id;
  delete order.reference_id;
  delete order.salla_reference_id;
  const credentialsAvailable = Boolean(credentialsPrepared() && assignedAccount?.mailbox_alias && (otp || decryptPassword(connection.password)));
  delete order.payment_status;
  delete order.customer_device_resets_used;
  delete order.reset_has_contact;
  delete order.reset_active;
  delete order.tracking_token;
  delete order.locked_device_name;
  delete order.locked_device_fingerprint_hash;
  const firstVault = !order.device_bind_token_hash && streaming;
  delete order.device_bind_token_hash;
  delete order.locked_browser_fingerprint_hash;
  delete order.locked_browser_family;
  delete order.locked_os_name;
  delete order.registered_country_code;
  order.account_email = accountEmail;
  if (!otp) order.account_password = accountPassword;
  order.profile_name = profileName;
  order.profile_pin = profilePin;
  order.account_mode = accountMode;
  order.credentials_available = credentialsAvailable;
  order.credentials_issue = credentialsAvailable ? null : !assignedAccount ? 'no_assignment'
    : !assignedAccount.mailbox_alias || (!otp && !decryptPassword(connection.password)) ? 'account_credentials_missing'
      : Date.parse(assignment?.customer_expires_at || order.expires_at) <= Date.now() ? 'seat_expired' : 'order_not_ready';
  order.first_vault_ready = firstVault && order.credentials_available;
  if (!otp) order.password_change_allowed = false;
  order.security_activity = {
    activatedAt: state.active ? order.starts_at : null,
    expiresAt: order.expires_at,
    device: trustedDevice?.name || null,
    deviceTransferRemaining,
    successfulReferrals: referralCount,
    referralCoupon: order.referral_assigned_coupon || null,
  };
  if (violations) order.security_activity.violations = violations;
  order.security_cooldown_until = cooldownActive ? order.cooldown_until : null;
  delete order.cooldown_until;
  order.device_verified = deviceVerified;
  order.reauth_required = isCrunchyrollOrder(order) && deviceVerified && !reauthActive;
  delete order.device_locked_at;
  order.session_proof=publicProof;
  order.trusted_device = trustedDevice;
  const compensationAvailable = Boolean(deviceVerified && order.has_warranty && order.warranty_expires_at && new Date(order.warranty_expires_at) > new Date());
  const compensationEligible = compensationAvailable && Number(order.security_strikes || 0) === 0;
  const referralUrl=growth?.program ? 'https://advpro.app/?ref='+growth.program.code : null;
  const referralProgram=referralUrl ? {...growth.program,storeUrl:publicUrl(process.env.PUBLIC_STORE_URL || portalSettings.renewal_store_url) || 'https://advanced-pro.com/',url:referralUrl,target:5,enabled:true} : null;
  delete order.referral_assigned_coupon;
  delete order.referral_coupon_unlocked_at;
  const offerStart = order.acknowledged_at || order.starts_at;
  const offerMinutes=Math.min(Math.max(Number(portalSettings.upsell_duration_minutes)||30,1),1440),offerExpiresAt=offerStart?new Date(new Date(offerStart).getTime()+offerMinutes*60000):null;
  const upsellOffer=deviceVerified&&portalSettings.upsell_enabled&&offerExpiresAt>Date.now()&&publicUrl(portalSettings.upsell_url)?{title:portalSettings.upsell_title||'عرض خاص لعملائنا المميزين',description:portalSettings.upsell_description||'أضف منتجًا مكملًا بخصم حصري الآن',url:publicUrl(portalSettings.upsell_url),expiresAt:offerExpiresAt.toISOString()}:null;
  delete order.referral_code;
  delete order.security_strikes;
  return response.status(200).setHeader('Cache-Control', 'private, no-store').json({
    order,
    actions: {
      crunchyrollPortalUrl: (deviceVerified || order.first_vault_ready) && order.credentials_available && state.active && order.portal_type !== 'none' && isCrunchyrollOrder(order) ? publicUrl(process.env.CR_PORTAL_URL || process.env.CRUNCHYROLL_PORTAL_URL || process.env.PUBLIC_CRUNCHYROLL_PORTAL_URL || portalSettings.crunchyroll_portal_url || 'https://anime.advpro.app') : null,
      chatgptPortalUrl: deviceVerified && state.active && order.portal_type !== 'none' && order.service_type === 'chatgpt' ? portalUrl(process.env.GPT_PORTAL_URL || process.env.CHATGPT_PORTAL_URL || process.env.PUBLIC_CHATGPT_PORTAL_URL || portalSettings.chatgpt_portal_url || 'https://gpt.advpro.app') : null,
      supportWhatsapp: deviceVerified ? String(process.env.PUBLIC_SUPPORT_WHATSAPP || portalSettings.support_whatsapp || '').replace(/\D/g, '').slice(0, 20) || null : null,
      sallaReviewUrl: deviceVerified ? publicUrl(process.env.PUBLIC_SALLA_REVIEW_URL || portalSettings.salla_review_url) : null,
      renewalStoreUrl: deviceVerified ? publicUrl(portalSettings.renewal_store_url) : null,
      compensationEligible,
      compensationManualAvailable: compensationAvailable && !compensationEligible,
      referralUrl,
      referralProgram,
      referralState: !deviceVerified ? 'verify' : referralProgram ? 'active'
        : portalSettings.referral_coupon_enabled === false ? 'disabled' : growth ? 'unavailable' : 'retry',
      inviteRecovery:growth?.recovery===true,
      upsellOffer,
    },
    review: existingReview ? { submitted: true, ...existingReview } : { submitted: false, eligible, remainingMs },
  });
}


