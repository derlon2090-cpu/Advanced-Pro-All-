import { logoutDeclarationVersion, logoutDeclarationRequired, logoutDeclarationNote } from './logout-declaration.js';
import {invalidateSeatView} from './seat-updates.js';
import {createHmac,timingSafeEqual} from 'node:crypto';
import {officialHosts,requestHost} from './host-routing.js';
import {takePublicRateLimit} from './shared-rate-limit.js';
import {evidencePhash} from './evidence-hash.js';
import {validateOtpProof} from './otp-proof.js';

const DAY=86400000;
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const secret=()=>process.env.DEVICE_BINDING_SECRET;
const stamp=value=>Date.parse(value)||0;
const current=(s,o,now,decisionOnly=false)=>s && o && !s.released_at && !s.reassigned_at && !['expired','revoked'].includes(s.status)
  && ((o.requested_account_mode==='private'&&s.profile_number==null)||(Number(s.profile_number)>=1&&Number(s.profile_number)<=4)) && o.service_type==='crunchyroll'
  && o.payment_status==='paid' && !o.archived_at && (['active','delivered'].includes(o.status)||(decisionOnly&&o.status==='suspended'))
  && !['cancelled','canceled','refunded','ملغى','مسترد'].includes(String(o.salla_status||'').toLowerCase())
  && stamp(o.expires_at)>now && (!s.customer_expires_at||stamp(s.customer_expires_at)>now);
const mac=(s,orderId,end)=>createHmac('sha256',secret()).update(JSON.stringify([
  'seat-logout-v1',orderId,s.id,s.email_account_id,s.profile_number,s.assigned_at,end
])).digest('base64url');

// The fragment is not an order tracking credential. The server only accepts it on the support endpoint.
export function supportUrl(s,o,now=Date.now()){
  if(!secret()||!current(s,o,now)||!uuid.test(o.id)||!uuid.test(s.id)||!s.assigned_at)return null;
  const end=Math.min(stamp(o.expires_at),Math.floor(now/DAY)*DAY+8*DAY);
  return 'https://'+officialHosts.crunchyroll+'/seat-help#'+o.id+'.'+end+'.'+mac(s,o.id,end);
}
export function ticketState(o,t,now=Date.now()){
  if(!t)return o.reset_login_used?'consumed':'none';
  if(t.reset_status==='consumed'||o.reset_login_used)return 'consumed';
  if(t.reset_status==='rejected')return 'rejected';
  if(t.reset_status==='pending_admin')return 'pending';
  if(t.status!=='approved'||t.reset_status!=='approved_ready'||!t.reviewed_at)return 'blocked';
  if(stamp(o.login_grant_used_at)>=stamp(t.reviewed_at)||stamp(o.otp_last_delivery_at)>stamp(t.reviewed_at))return 'consumed';
  if(stamp(t.reset_approved_expires_at)<=now)return 'expired';
  if(stamp(o.login_grant_until)>now||t.reset_activated_at)return 'opened';
  return 'accepted';
}
const sameSeat=(s,t)=>!t||((!t.old_email_account_id||t.old_email_account_id===s.email_account_id)&&stamp(t.created_at)>=stamp(s.assigned_at));
export function supportSummary(s,o,t,now=Date.now()){
  if(!current(s,o,now))return null;
  const state=sameSeat(s,t)?ticketState(o,t,now):'previous';
  const initial=o.primary_login_used===false&&!o.otp_confirmed_at&&!o.otp_last_delivery_at;
  const eligible=o.primary_login_used===!!o.otp_confirmed_at&&!o.vault_frozen&&!o.reset_login_used&&o.proof_verdict!=='CONFLICT';
  return {state,ticketId:t?.id||null,link:state==='none'&&!o.vault_frozen?supportUrl(s,o,now):null,
    initial,until:state==='opened'?(o.login_grant_until||null):
      state==='accepted'?t.reset_approved_expires_at:null,
    canGrant:state==='accepted'&&eligible&&!!t.proof_image_mime,eligible};
}

const fields='id,requested_account_mode,otp_last_delivery_at,order_number,service_type,payment_status,status,archived_at,salla_status,expires_at,primary_login_used,reset_login_used,vault_frozen,otp_confirmed_at,proof_verdict,login_grant_until,login_grant_used_at';
const ticketFields='id,order_id,old_email_account_id,order_blocked_at,decision_reason,status,reset_status,proof_image_mime,reviewed_at,created_at,reset_activated_at,reset_approved_expires_at';
async function readTicket(db,orderId){
  const result=await db('compensation_requests?select='+ticketFields+'&ticket_category=eq.otp_device_reset&order_id=eq.'+orderId+'&limit=1');
  if(!result.ok)throw Error('ticket');
  return (await result.json())[0];
}
async function readSeat(db,id,decisionOnly=false){
  const result=await db('account_assignments?select=id,email_account_id,profile_number,assigned_at,status,released_at,reassigned_at,customer_expires_at,orders('+fields+'),email_accounts(account_mode,is_active,archived_at,service_type)&order_id=eq.'+id+'&released_at=is.null&limit=1');
  if(!result.ok)throw Error('seat');
  const [s]=await result.json(), a=s?.email_accounts;
  if(!a?.is_active||a.archived_at||a.account_mode!==(s.orders?.requested_account_mode||'shared')||a.service_type!=='crunchyroll'||!current(s,s.orders,Date.now(),decisionOnly))return null;
  return s;
}
const clean=(v,n)=>typeof v==='string'&&v.trim().length>=2&&v.length<=n&&!/[<>\u0000-\u001f\u202a-\u202e\u2066-\u2069]/.test(v)?v.trim():'';
export async function seatSupport(request,response,db){
  const fail=(n,message)=>response.status(n).json({message});
  const invalid=()=>fail(404,'الرابط غير صالح أو انتهت صلاحيته. اطلب رابطًا جديدًا من الدعم.');
  const unavailable=()=>fail(503,'تعذّر التحقق من الطلب حاليًا. حاول مجددًا.');
  if(requestHost(request)!==officialHosts.crunchyroll||request.method!=='POST')return invalid();
  const {token,action}=request.body||{};
  if(!secret()||!['status','submit'].includes(action)||typeof token!=='string'||token.length>110)return invalid();
  const [id,time,sig,extra]=token.split('.');
  if(extra!==undefined||!uuid.test(id)||!/^\d{13}$/.test(time)||Number(time)<=Date.now()||!/^[a-zA-Z0-9_-]{43}$/.test(sig))return invalid();
  try{
    const allowed=await takePublicRateLimit({db,request,scope:'seat_support_'+action,limit:action==='submit'?6:30,windowSeconds:60});
    if(allowed!==true)return allowed===false?fail(429,'محاولات متقاربة. انتظر دقيقة ثم أعد المحاولة.'):unavailable();
    const s=await readSeat(db,id,action==='status');
    if(!s||!timingSafeEqual(Buffer.from(sig),Buffer.from(mac(s,id,Number(time)))))return invalid();
    const o=s.orders;
    const answer=t=>{
      // Only the support decision is public. A manual login permission is owner-only.
      const state=!t?'none':!sameSeat(s,t)?'previous':t.status==='approved'?'accepted':t.status==='rejected'?'rejected':'pending';
      const rejection=state==='rejected'&&t.order_blocked_at;
      if(o.status==='suspended'&&!rejection)return invalid();
      return response.status(200).json({orderNumber:o.order_number,profile:o.requested_account_mode==='private'?null:s.profile_number,state,
        ...(rejection?{orderBlocked:true,rejectionReason:String(t.decision_reason||'').slice(0,250)}:{})});
    };
    const previous=await readTicket(db,id);
    if(o.status==='suspended'||previous||o.reset_login_used)return answer(previous);
    if(o.vault_frozen||o.proof_verdict==='CONFLICT')return fail(409,'الطلب موقوف للمراجعة الأمنية. تواصل مع الدعم.');
    if(action==='status')return answer(null);
    const {device,os,proof,loggedOut}=request.body;
    if(request.body.logoutDeclaration!==logoutDeclarationVersion)return fail(400,logoutDeclarationRequired);
    if(loggedOut!==true||!clean(device,60)||!clean(os,40))return fail(400,'أدخل الجهاز وإصدار النظام وأكّد تسجيل الخروج.');
    const image=validateOtpProof(proof);
    if(!image.ok)return fail(image.status,'أرفق صورة PNG أو JPEG أو WebP صالحة بحجم لا يتجاوز 1 ميجابايت.');
    const bits=await evidencePhash(Buffer.from(image.data.split(',')[1],'base64'));
    if(!bits)return fail(400,'تعذّرت قراءة الصورة. أرفق لقطة شاشة واضحة.');
    // One immutable proof per order, including customers awaiting a provider confirmation.
    // The unique index also protects against retries from the normal portal.
    const saved=await db('compensation_requests?select='+ticketFields,{method:'POST',
      headers:{Prefer:'return=representation'},body:JSON.stringify({
        order_id:id,old_email_account_id:s.email_account_id,reason:'signed_out',customer_note:logoutDeclarationNote,
        status:'submitted',review_mode:'manual_review',ticket_category:'otp_device_reset',reset_status:'pending_admin',
        proof_image_data:image.data,proof_image_mime:image.mime,evidence_image_hash:image.hash,evidence_image_phash:bits,
        raw_device_name:device.trim(),raw_os_version:os.trim(),normalized_device_label:device.trim(),normalized_os_version:os.trim()
      })});
    if(saved.status===409){
      const existing=await readTicket(db,id);
      return existing?answer(existing):fail(409,'تعذّر حفظ الإثبات. جرّب صورة حديثة.');
    }
    if(!saved.ok)return unavailable();
    const [t]=await saved.json();
    if(!t)return unavailable();
    return answer(t);
  }catch{return unavailable()}
}

export async function grantSeatLogin(request,response,db,admin){
  const {orderId,ticketId,assignmentId,confirmed}=request.body||{};
  const fail=(n,message)=>response.status(n).json({message});
  if(request.method!=='POST'||confirmed!==true||![orderId,ticketId,assignmentId].every(id=>typeof id==='string'&&uuid.test(id)))return fail(400,'تأكد من بيانات الطلب والمقعد.');
  try{
    const [s,t]=await Promise.all([readSeat(db,orderId),readTicket(db,orderId)]);
    if(!s||s.id!==assignmentId||t?.id!==ticketId||!supportSummary(s,s.orders,t)?.canGrant)
      return fail(409,'يلزم اعتماد ساري لبلاغ الخروج على هذا المقعد.');
    // The RPC rechecks the assignment, order and approved ticket while holding row locks.
    const r=await db('rpc/review_seat_logout',{method:'POST',body:JSON.stringify({
      p_action:'confirm',p_actor:admin,p_order:orderId,p_assignment:assignmentId,p_id:ticketId
    })});
    if(!r.ok)throw Error('grant');
    const result=await r.json();
    if(result.status!=='ok')return fail(409,'تعذّر فتح نافذة أخرى. تحقق من الجلسة والجهاز ومن عدم وجود صلاحية سارية.');
    // A failed notification must not reverse a committed grant or prompt a duplicate.
    await invalidateSeatView(orderId,assignmentId).catch(()=>false);
    return response.status(200).json({ok:true,initial:result.initial===true});
  }catch{return fail(503,'تعذّر التحقق من صلاحية التصفير. حدّث الحالة قبل المحاولة مجددًا.')}
}
