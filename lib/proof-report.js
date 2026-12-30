import {createHash,createHmac} from 'node:crypto';
import {safeEqualSecret} from './timing-safe.js';
import {officialHosts} from './host-routing.js';
import {signedSeconds} from './otp-diagnostics.js';
import {redact} from './proof-redaction.js';
import {platformDetails} from './crunchyroll-context.js';

const sha256=value=>createHash('sha256').update(value).digest('hex');
const mac=(id,digest)=>createHmac('sha256',process.env.DEVICE_BINDING_SECRET)
  .update('report-v1:'+id+':'+digest).digest('base64url');
export function verificationCode(order_id,report_sha256){
  return 'https://'+officialHosts.admin+'/api/admin/operations?'+new URLSearchParams({
    _route:'proof-seats',order_id,report_sha256,sig:mac(order_id,report_sha256)
  });
}

// Reached exclusively through the existing authenticated admin handler.
async function verifyReport(db,request,response){
  response.setHeader('Cache-Control','private, no-store');
  const {order_id:id,report_sha256:digest,sig,pdf_sha256:file}=request.query;
  const reject=()=>response.status(400).json({valid:false,message:'لم تتم مطابقة التقرير.'});
  if(request.method!=='GET'||!process.env.DEVICE_BINDING_SECRET||
    !/^[a-f0-9-]{36}$/.test(id)||!/^[a-f0-9]{64}$/.test(digest)||
    !safeEqualSecret(sig,mac(id,digest))||(file!==undefined&&!/^[a-f0-9]{64}$/.test(file)))return reject();
  const result=await db('audit_logs?select=entity_id&entity_type=eq.order&entity_id=eq.'+id+
    '&action=eq.signed_seat_report&metadata->>report_sha256=eq.'+digest+
    (file?'&metadata->>pdf_sha256=eq.'+file:'')+'&limit=1');
  if(!result.ok)return response.status(503).json({valid:false,message:'تعذر فتح سجل التدقيق.'});
  const rows=await result.json();
  if(rows.length!==1||rows[0].entity_id!==id)return reject();
  return response.status(200).json({valid:true,file_verified:Boolean(file),
    message:file?'تطابق الملف الموقّع مع النسخة الصادرة.':'الرمز مطابق لسجل صادر. اختر ملف PDF الأصلي للتحقق من كامل محتواه.'});
}

export function reportChain(seat,events){
  const byId=new Map(events.map(e=>[e.id,e]));
  const d=byId.get(seat.session_ref);
  if(byId.size!==events.length||events.some(e=>!e.id||e.order_id!==seat.order_id||
      (e.account_id&&e.account_id!==seat.email_account_id))||
      (seat.session_ref&&d?.decision!=='session_intent'))throw Error('ORDER_SCOPE');
  const linked=(ref,decision)=>{
    if(!ref)return;
    const e=byId.get(ref);
    if(e?.decision!==decision||e.session_proof_hash!==d.session_proof_hash||e.account_id!==d.account_id)throw Error('ORDER_SCOPE');
    return e;
  };
  const vault=linked(d?.vault_event_id,'vault_opened');
  const approval=linked(d?.declaration_event_id,'declaration_locked');
  const conflict=seat.proof_verdict==='CONFLICT'||d?.verdict==='CONFLICT';
  const status=conflict?'CONFLICT':d?.closure_status==='code_confirmed_and_logged'?d.closure_status:
    d?.verdict==='MATCH'&&seat.proof_verdict==='MATCH'?'MATCH':'UNVERIFIED';
  return {
    ...platformDetails(d?.device_name,null),
    vault_opened_at:vault?.vault_opened_at,location:[vault?.country_code,vault?.city_name].filter(Boolean).join(' / '),
    browser_ref:vault?.browser_dna_hash?.slice(0,16),
    declaration_locked_at:approval?.declaration_locked_at||d?.declaration_locked_at,
    session_ref:d?.id,session_intent_at:d?.session_intent_at,proof_ref:d?.session_proof_hash?.slice(0,16),
    otp_received_at:d?.otp_received_at,otp_delivered_at:d?.otp_delivered_at,otp_expires_at:d?.otp_expires_at,
    imap_last_checked_at:d?.imap_last_checked_at,status,confirmed_at:d?.closed_at||(status==='MATCH'?d.mail_received_at:null)
  };
}

// Provider confirmation and receipt of a code are two different timestamps.
// Never infer a successful login or a link from either signed time difference.
export function evidenceTiming(event){
  const confirmation=signedSeconds(event.session_intent_at,event.mail_received_at);
  const delivered=signedSeconds(event.session_intent_at,event.otp_received_at);
  return {
    confirmation:confirmation??(Number.isFinite(event.delta_seconds)?event.delta_seconds:null),
    receipt:delivered
  };
}

const localTime=value=>value?new Date(value).toISOString().slice(0,19).replace('T',' '):'—';
export function proofSummary(number,entry) {
  const country=/^[A-Z]{2}$/.test(entry.country)?new Intl.DisplayNames('ar',{type:'region'}).of(entry.country):'';
  const location=[country,entry.city].filter(Boolean).join('، ')||'غير متاح';
  const timing=evidenceTiming(entry);
  const reasons={pre_intent_unverified:'رسالة سابقة بلا إثبات ارتباط بالطلب',lookback_contention:'تزامن طلب آخر على الحساب',
    pre_intent_lookback:'سبق وصول الرسالة فتح النافذة',no_recent_code:'لم يصل كود جديد',code_confirmed_and_logged:'انتهت مهلة الكود بسلامة فحص البريد',tier_conflict:'اختلاف في سياق الدخول',proof_verified:'تطابقت بيانات الجلسة',
    concurrent_intent_collision:'تزامنت عدة طلبات على الحساب',mail_sync_delayed:'تأخرت مزامنة البريد',
    unsolicited_confirmations:'ورد تأكيد خارج النافذة أو تكرر التأكيد',no_session_proof:'لم يكتمل إثبات الجلسة',
    duplicate_evidence:'سبق استخدام الصورة',similar_evidence_phash:'تشابهت الصورة مع إثبات سابق'};
  return ['سجل البوابة للطلب #'+number+' (UTC)','طلب الدخول '+localTime(entry.session_intent_at),
    ...(timing.receipt===null?[]:['وصول الكود '+localTime(entry.otp_received_at)+' · الفارق '+timing.receipt+' ثانية']),
    'وصول رسالة التأكيد '+localTime(entry.mail_received_at),'الفارق '+(timing.confirmation??'—')+' ثانية',
    'الموقع '+location,'السياق المرصود '+(entry.observed_context||'—'),
    'النتيجة '+(entry.verdict==='CONFLICT'?'CONFLICT':entry.decision_reason==='code_confirmed_and_logged'?'code_confirmed_and_logged':entry.verdict||'UNVERIFIED')+' · '+(reasons[entry.decision_reason]||'يحتاج مراجعة')].join('\n');
}

export async function seatReport(db,request,response) {
  if(request.query.report_sha256!==undefined)return verifyReport(db,request,response);
  const id=request.query.accountId;
  if(request.method!=='GET'||!/^[a-f0-9-]{36}$/i.test(id))return response.status(400).json({code:'INVALID_ACCOUNT'});
  const result=await db('proof_seats?select=*&email_account_id=eq.'+id+'&order=entry_rank.asc.nullslast,assigned_at.asc');
  if(!result.ok)return response.status(503).json({code:'SEATS_UNAVAILABLE'});
  const rows=await result.json();
  const seats=[1,2,3,4].map(profile_number=>rows.find(x=>x.profile_number===profile_number)||{profile_number,empty:true});
  if(rows.length!==seats.filter(x=>!x.empty).length)return response.status(409).json({message:'تعارض في تخصيص المقاعد، راجع الحساب.'});
  return response.status(200).json({seats});
}

// The order comes from device verification or the authenticated admin, never a report body.
export async function orderReport(db,id,response,customerProof=null) {
  response.setHeader('Cache-Control','private, no-store');
  if(!/^[a-f0-9-]{36}$/i.test(id))return response.status(400).json({code:'INVALID_ORDER'});
  if(!process.env.PROOF_P12_BASE64||!process.env.PROOF_P12_PASSWORD)
    return response.status(503).json({message:'شهادة توقيع التقارير غير مهيأة.'});
  try {
    const found=await db('proof_seats?select=order_id,email_account_id,profile_number,declared_device_category,order_number,customer_name,entry_rank,first_entry,assigned_at,device_name,declared_device_normalized,proof_verdict,proof_reason,session_intent_at,mail_received_at,delta_seconds,session_ref&order_id=eq.'+id+'&limit=2');
    if(!found.ok)throw Error();
    const seats=await found.json();
    if(seats.length!==1||seats[0].order_id!==id||!seats[0].profile_number)return response.status(404).json({message:'لا يوجد مقعد نشط لهذا الطلب.'});
    const events=[];
    for(let offset=0;;offset+=200){
      const result=await db('device_access_events?select=order_id,id,account_id,session_proof_hash,vault_event_id,declaration_event_id,browser_dna_hash,vault_opened_at,declaration_locked_at,otp_received_at,otp_delivered_at,otp_expires_at,closed_at,closure_status,imap_last_checked_at,occurred_at,decision,confidence,device_name,city_name,country_code,session_intent_at,mail_received_at,delta_seconds,verdict,decision_reason,linked_event_id&order_id=eq.'+id+'&occurred_at=gte.'+encodeURIComponent(seats[0].assigned_at)+'&order=occurred_at.asc,id.asc&limit=200&offset='+offset);
      if(!result.ok)throw Error();
      const page=await result.json();
      if(page.some(event=>event.order_id!==id))throw Error();
      events.push(...page);
      if(page.length<200)break;
    }
    const seat=seats[0],chain=reportChain(seat,events);
    const intent=events.find(e=>e.id===chain.session_ref);
    if(customerProof!==null && (!intent||!safeEqualSecret(customerProof,intent.session_proof_hash)||
        (!chain.otp_delivered_at&&chain.status!=='MATCH')))
      return response.status(409).json({message:'يتاح التقرير بعد تسليم الكود للجهاز الموثّق.'});
    let noticeMessageId;
    const references=events.filter(e=>e.linked_event_id);
    for(const e of references){
      if(!/^[a-f0-9-]{36}$/.test(e.linked_event_id))throw Error('ORDER_SCOPE');
      const found=await db('mail_security_events?select=id,linked_event_id,email_account_id,suspected_order_id,provider_message_id,event_type&id=eq.'+e.linked_event_id+'&limit=2');
      if(!found.ok)throw Error('MAIL_RECORD');
      const rows=await found.json(),mail=rows[0];
      if(rows.length!==1||mail.id!==e.linked_event_id||mail.linked_event_id!==e.id||
        mail.email_account_id!==seat.email_account_id||mail.suspected_order_id!==id)throw Error('ORDER_SCOPE');
      // Use only the reciprocal link for this exact intent. Never choose the latest notice by time.
      if(e===intent&&mail.event_type==='login_confirmed'&&/^proof:[a-f0-9]{64}$/.test(mail.provider_message_id))
        noticeMessageId=mail.provider_message_id.slice(6);
    }
    // Only provider and manually verified events for this allocation. Never send admin notes to the PDF renderer.
    const confirmations=[],noticeMatches=[];
    for(let offset=0;;offset+=200){
      const log=await db('audit_logs?select=entity_id,action,created_at,message_id:metadata->>message_id,device:metadata->>reported_device_os,location:metadata->>reported_location,provider_time:metadata->>confirmed_at,provider_time_supplied:metadata->>provider_time_supplied,logout_at:metadata->>logout_at,checked_at:metadata->>checked_at&entity_type=eq.order&entity_id=eq.'+id+'&action=in.(login_confirmed,manual_logout)&created_at=gte.'+encodeURIComponent(seats[0].assigned_at)+'&order=created_at.asc,id.asc&limit=200&offset='+offset);
      if(!log.ok)throw Error();
      const page=await log.json();
      for(const item of page){
        if(item.entity_id!==id)throw Error();
        if(item.action==='login_confirmed'){
          if(noticeMessageId&&item.message_id===noticeMessageId)noticeMatches.push(item.device);
          confirmations.push({order_id:id,recorded:item.created_at,device:item.device,location:item.location,
            login:item.provider_time_supplied==='true'?item.provider_time:null});
        }else if(item.action==='manual_logout'&&confirmations.length){
          Object.assign(confirmations.at(-1),{logout:item.logout_at,checked:item.checked_at||item.created_at});
        }
      }
      if(page.length<200)break;
    }
    if(noticeMatches.length===1)Object.assign(chain,platformDetails(intent.device_name,noticeMatches[0]));
    const { signedPdf }=await import('./proof-pdf.js');
    // The embedded digest covers the report data. The signed bytes have a separate digest
    // because they include the QR, signature and issue time. Never overwrite earlier issues.
    const record=redact({seat,chain,events:events.map(({browser_dna_hash,...rest})=>rest),confirmations});
    const report_sha256=sha256(JSON.stringify(record));
    const bytes=await signedPdf(id,record.seat,record.events,record.confirmations,record.chain,report_sha256);
    const logged=await db('audit_logs',{method:'POST',body:JSON.stringify({
      actor_type:'system',entity_type:'order',entity_id:id,action:'signed_seat_report',
      metadata:{report_sha256,pdf_sha256:sha256(bytes),session_ref:chain.session_ref,status:chain.status,
        viewer_os:chain.viewer_os,notice_os:chain.notice_os,platform_delta_noted:chain.platform_delta_noted}
    })});
    if(!logged.ok)throw Error('AUDIT_UNAVAILABLE');
    response.setHeader('Content-Type','application/pdf');
    response.setHeader('Content-Disposition','attachment; filename="order-'+id+'.pdf"');
    return response.status(200).send(bytes);
  }catch{return response.status(503).json({message:'تعذّر التحقق من السجل أو توقيع التقرير.'})}
}
