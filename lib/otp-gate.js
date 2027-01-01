import { createHash } from 'node:crypto';
import { isConfirmedLogin } from './otp-status.js';
import {mailDiagnostic} from './otp-diagnostics.js';
import { encryptSensitivePayload, decryptSensitivePayload, decryptPassword } from './account-credentials.js';
import { currentStreamCategory, screenCountryCode, seatCategories } from './crunchyroll-seat.js';

const hash = value=>createHash('sha256').update(value).digest('hex');
const codePattern=/^\d{6}$/;
export function detectBrowserAttempt(value) {
  const patterns=(process.env.BLOCKED_OTP_CLIENT_PATTERNS || 'chrome,safari,firefox,edge,opera,brave,browser,web,windows,macos,mac os,macintosh,linux,crios,fxios,edg,opr').split(',').map(x=>x.trim().toLowerCase()).filter(Boolean);
  const text=String(value||'').toLowerCase();
  return patterns.some(word=>(' '+text+' ').includes(' '+word+' ') || text.split(/[^a-z0-9]+/).includes(word));
}
export function otpConsent(allow) {
  const consent_text='أُقرّ بعدم تغيير أيٍّ من بيانات الحساب أو محاولة تغيير كلمة المرور أو البريد الإلكتروني، وأوافق على أن أي مخالفة تؤدي إلى تسجيل مخالفة رقمية وسحب الحساب دون استرداد المبلغ.';
  return {consent_version:5,consent_text,consent_text_hash:hash(consent_text),allow_browser_login:allow};
}
export function vaultPassword(otp,connection) {
  return otp ? {} : {account_password:decryptPassword(connection.password)};
}
export async function gate(db,p_action,p_account,p_order,p_data) {
  if(p_action==='mail')p_data={...p_data,proof_window:Number.parseInt(process.env.PROOF_WINDOW_SECONDS,10)||120};
  const res=await db('rpc/otp_gate',{method:'POST',body:JSON.stringify({p_action,p_account,p_order,p_data})}).catch(()=>null);
  if(!res?.ok){
    const error=await res?.json().catch(()=>null);
    console.warn('otp_gate_failed',{action:p_action,http:res?.status||0,
      code:/^(?:[A-Z0-9]{5}|PGRST\d{3})$/.test(error?.code||'')?error.code:'unknown'});
    return {status:'unavailable'};
  }
  return res.json();
}

const platformTypes=[
  ['android_tv',/\b(?:android|google)[ -]?tv\b/i],['apple_tv',/\b(?:apple[ -]?tv|tvos)\b/i],
  ['iphone',/\biPhone\b/i],['ipad',/\biPad(?:OS)?\b/i],['ios',/\biOS\b/i],
  ['macos',/\b(?:macOS|Macintosh|Mac OS X)\b/i],['xbox',/\bxbox\b/i],['playstation',/\b(?:play\s*station|PS[345])\b/i]
];
const platformKeys=new Set([...Object.keys(seatCategories),...platformTypes.map(([name])=>name)]);
function comparisonPlatform(label,family){
  if(!family || family==='other' || currentStreamCategory(label)!==family)return family;
  return platformTypes.find(([,pattern])=>pattern.test(label))?.[0]||family;
}

// A rejected message can belong to a shared mailbox. Only describe the device
// already bound by the gate to this order, browser and particular login attempt.
export async function withDeviceComparison(db,result,order,accountId,session) {
  if(!['blocked_device_mismatch','device_mismatch_otp'].includes(result.status) ||
    !order?.id || !accountId || !session?.session_proof_hash || !session.binding || !session.consent_text_hash ||
    !Number.isFinite(Date.parse(result.window_started_at)))return result;
  const start=result.window_started_at;
  const expected=order.bound_stream_device_type;
  if(!Object.hasOwn(seatCategories,expected))return result;
  try{
    const query=new URLSearchParams({select:'device,binding,consent_hash',account_id:'eq.'+accountId,
      order_id:'eq.'+order.id,started_at:'eq.'+start,status:'eq.'+result.status,limit:'2'});
    const response=await db('otp_sessions?'+query,{signal:AbortSignal.timeout(1800)});
    if(!response.ok)return result;
    const rows=await response.json();
    if(rows.length!==1 || rows[0].binding!==session.binding || rows[0].consent_hash!==session.consent_text_hash)return result;
    const attempted=currentStreamCategory(rows[0].device);
    if(!attempted || attempted==='other')return result;
    const comparison={expected:comparisonPlatform(order.bound_stream_device_name,expected),
      attempted:comparisonPlatform(rows[0].device,attempted)};
    if(expected==='android' && attempted==='android'){
      const history=new URLSearchParams({select:'action',entity_type:'eq.order',entity_id:'eq.'+order.id,
        action:'eq.viewing_platform_corrected',created_at:'gt.'+start,limit:'1'});
      const audit=await db('audit_logs?'+history,{signal:AbortSignal.timeout(1400)});
      if(audit.ok && (await audit.json())[0]?.action==='viewing_platform_corrected'){
        comparison.expected='linux';
        comparison.corrected=true;
      }
    }
    return {...result,device_comparison:comparison};
  }catch{return result}
}

// Only skip a scan on the snapshot. The database arbitrates every successful claim.
export function imapPollPlan(state,lastChecked){
  const now=Date.parse(state.server_now),start=Date.parse(state.window_started_at);
  const age=now-start,last=Date.parse(lastChecked);
  if(state.status!=='waiting'||state.otp_code||state.sealed||state.otp_delivered_at||state.code_received_at||
    !(age>=0&&age<120000&&now<Date.parse(state.expires_at)))return null;
  const interval=age<30000?9:15;
  const guard=last<start?5:interval;
  return {interval,throttled:Number.isFinite(last)&&now-last<guard*1000};
}

// The gate alone assigns mail. Never populate a proof from the polling browser.
// verified_otp_grace checks the Gmail arrival against the stored vault, locked
// viewing device and unique waiting session. Only the IMAP reader adds a UID.
export function otpMailVerdict(result,orderId) {
  if (orderId && result.order_id && result.order_id!==orderId) return 'order_mismatch';
  switch (result.status) {
    case 'duplicate': return 'already_linked';
    case 'unsolicited_otp_attempt': return 'outside_window';
    case 'missing': return 'order_mismatch';
    case 'unavailable': return 'gate_unavailable';
    case 'approved': case 'allowed_with_note': case 'older_code': case 'blocked':
    case 'browser_login_attempt': case 'blocked_browser': case 'device_mismatch_otp':
    case 'otp_resend_mismatch': case 'inactive': case 'frozen': return result.status;
    default: return 'gate_rejected';
  }
}
export function mailEvidence(mail) {
  const {kind,otp_code,reported_device_os:device,reported_location:location,received_at,messageId}=mail;
  if (!['login_otp','login_confirmed','forbidden_account_action'].includes(kind) || !messageId ||
    !Number.isFinite(Date.parse(received_at)) || (Date.parse(received_at)>Date.now()+300000 || Date.now()-Date.parse(received_at)>(kind==='login_confirmed'?86400000:300000))) return null;
  const safe=value=>typeof value==='string' && value.length<=120 && !/https?:|www\.|[<>\r\n]/i.test(value);
  const common={kind,received_at,message_id:hash(messageId),reported_device_os:safe(device)?device:'',
    reported_location:safe(location)?location:''};
  if(kind==='forbidden_account_action') return {...common,subject:safe(mail.subject)?mail.subject:''};
  if(kind==='login_confirmed') return safe(device)&&safe(location)&&device&&location ? {...common,
    provider_time_supplied:Number.isFinite(Date.parse(mail.confirmed_at)),
    confirmed_at:Number.isFinite(Date.parse(mail.confirmed_at)) ? new Date(mail.confirmed_at).toISOString() : received_at,
    browser:detectBrowserAttempt(device),country:screenCountryCode(location),family:currentStreamCategory(device)} : null;
  if (!safe(device)||!safe(location)||!device||!location||!codePattern.test(otp_code)||device.includes(otp_code)||location.includes(otp_code)) return null;
  return {...common,browser:detectBrowserAttempt(device),country:screenCountryCode(location),
    family:currentStreamCategory(device),sealed:encryptSensitivePayload({otp_code})};
}
export function publicOtp(result) {
  if (['code_confirmed_and_logged','confirmation_pending','confirmation_conflict'].includes(result.status)) {
    return {status:result.status, confirmed_at:result.confirmed_at, report_available:true};
  }
  if(isConfirmedLogin(result.status))return {
    status:'login_confirmed',confirmed_at:result.confirmed_at,reported_location:result.reported_location,
    reported_device_os:result.reported_device_os||result.verified_crunchyroll_client
  };
  if (String(result.status).startsWith('login_confirmed_')) return {status:'unavailable'};
  if (result.status==='revealed' && !result.sealed &&
      Date.parse(result.server_now)-Date.parse(result.window_started_at)>600000) {
    return {status:'confirmation_timeout'};
  }
  const {status,code,remaining,quota,primary_login_used,empty_window_retries,browser_strikes,retry_after_seconds,seconds,allow_browser_login,
    expires_at,window_started_at,server_now,reveal_expires_at,confirmed_at,device_verified,verified_crunchyroll_client}=result;
  const data={status,code,remaining,quota,primary_login_used,empty_window_retries,browser_strikes,retry_after_seconds,seconds,allow_browser_login,
    expires_at,window_started_at,server_now,reveal_expires_at,confirmed_at,device_verified,verified_crunchyroll_client,
    reported_device_os:result.reported_device_os,reported_location:result.reported_location};
  if(status==='waiting' && result.sync_throttled===true)data.sync_throttled=true;
  if(['available','check_android'].includes(result.android_correction))data.android_correction=result.android_correction;
  if(['blocked_device_mismatch','device_mismatch_otp'].includes(status)){
    delete data.reported_device_os;
    delete data.reported_location;
    delete data.verified_crunchyroll_client;
    const c=result.device_comparison;
    if(c && platformKeys.has(c.expected) && platformKeys.has(c.attempted)){
      data.device_comparison={expected:c.expected,attempted:c.attempted,
        corrected:c.corrected===true && c.expected==='linux' && c.attempted==='android'};
    }
  }
  if (result.otp_delivered_at && result.otp_expires_at) {
    data.otp_delivered_at=result.otp_delivered_at;
    data.otp_expires_at=result.otp_expires_at;
    data.report_available=true;
  }
  if(primary_login_used){
    delete data.primary_login_used;
    delete data.remaining;
    delete data.quota;
  }
  if (result.sealed && ['approved','allowed_with_note','revealed'].includes(status)) {
    let code;
    try{code=decryptSensitivePayload(result.sealed)?.otp_code}catch{code=null}
    if(!codePattern.test(code||'')){
      mailDiagnostic('decrypt_failed');
      return {status:'unavailable',code:'MAIL_SYNC_DELAYED',message:'تعذّر عرض الكود. أعد التحقق داخل النافذة الحالية.'};
    }
    return {...data,otp_code:code,reported_device_os:result.reported_device_os,reported_location:result.reported_location};
  }
  const messages={
    locked:'تُفتح هذه الخطوة تلقائياً فور فتح الخزنة واعتماد جهازك في الخطوة السابقة',
    blocked_device_mismatch:'حُجب الكود لأن جهاز المحاولة لا يطابق جهاز المشاهدة المعتمد.',
    blocked_country:'تعذّرت مطابقة دولة المحاولة مع الدولة المسجّلة للطلب، فحُجب الكود.',
    blocked_forbidden:'تم رصد محاولة غير مصرح بها على إعدادات الحساب وتم حجبها وتجميد الاشتراك وإلغاء الضمان وفقاً للإقرار الموافق عليه.',
    expired_retryable:'انتهت النافذة دون عرض كود مطابق. افتح نافذة جديدة قبل طلب الكود من التطبيق.',
    expired_cooldown:'انتهت المحاولتان دون عرض كود مطابق. تواصل مع الدعم برقم الطلب.',
    blocked_browser:result.notice_only?'وصل إشعار بدخول من متصفح. استخدم تطبيق Crunchyroll الرسمي على جهازك المعتمد.':('حُجب كود المتصفح لحماية الحساب. استخدم تطبيق Crunchyroll الرسمي ثم أعد المحاولة.'+(browser_strikes?' • المحاولات المحجوبة: '+browser_strikes:'')),
    blocked:'تم حجب الكود لأن الجهاز أو الدولة لا يطابقان بيانات الطلب الموثّقة.',
    frozen:result.reason==='forbidden_email_action'?'تم رصد محاولة غير مصرح بها (طلب إعادة تعيين كلمة مرور أو تغيير بيانات الحساب). تم حجب الطلب وتجميد الاشتراك وإلغاء الضمان وفقاً للإقرار الموافق عليه.':'الوصول إلى الخزنة موقوف. تواصل مع الدعم لمراجعة حالة الطلب.',
    consent_required:'أعد فتح الخزنة واقرأ الإقرار الحالي ووافق عليه.',busy:'جهاز آخر يستلم رمز دخول الآن.',
    cooldown:'انتظر قبل طلب كود آخر.',quota:'نفدت حصة الأكواد. تواصل مع الإدارة.',expired:'انتهت نافذة الاستلام.',
    revealed:'سبق عرض الكود.',inactive:'تعذّر التحقق من صلاحية الاشتراك.',unavailable:'تعذّر التحقق حالياً.'
  };
  return {...data,message:messages[status]};
}
export function sendOtp(response,result) {
  const http={locked:403,blocked_device_mismatch:403,blocked_forbidden:403,reset_confirmation_required:403,busy_lock:409,expired_cooldown:429,busy:409,cooldown:429,quota:429,consent_required:403,frozen:403,inactive:403,missing:403,unavailable:503};
  const body=publicOtp(result);
  return response.status(http[body.status]||200).setHeader('Cache-Control','private, no-store').json(body);
}
