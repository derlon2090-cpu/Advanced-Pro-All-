import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { verificationCode, evidenceTiming } from './proof-report.js';
import { createRequire } from 'node:module';
import { pdfkitAddPlaceholder } from '@signpdf/placeholder-pdfkit';
import { P12Signer } from '@signpdf/signer-p12';
import { SignPdf } from '@signpdf/signpdf';

const require=createRequire(import.meta.url);
const arabic=require.resolve('@fontsource/noto-sans-arabic/files/noto-sans-arabic-arabic-400-normal.woff');
const stamp=v=>v?new Date(v).toISOString().slice(0,19).replace('T',' '):'--';
const formatter=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Riyadh',dateStyle:'short',timeStyle:'medium'});
const riyadh=v=>v?formatter.format(new Date(v)):'--';
export async function signedPdf(id,seat,events,confirmations=[],chain={},report_sha256) {
  if(Array.isArray(seat)||!Number.isInteger(seat.profile_number)||seat.profile_number<1||seat.profile_number>4||seat.order_id!==id||confirmations.some(c=>c.order_id!==id)||events.some(event=>event.order_id!==id))throw Error('ORDER_SCOPE');
  if(!process.env.PROOF_P12_BASE64||!process.env.PROOF_P12_PASSWORD)throw Error('SIGNING_REQUIRED');
  if(chain.session_ref&&!events.some(e=>e.id===chain.session_ref&&e.decision==='session_intent'))throw Error('ORDER_SCOPE');
  if(!/^[a-f0-9]{64}$/.test(report_sha256))throw Error('REPORT_REQUIRED');
  const qr=await QRCode.toBuffer(verificationCode(id,report_sha256),{errorCorrectionLevel:'M',margin:4,scale:6});
  const doc=new PDFDocument({size:'A4',margin:0,info:{Title:'Advanced Pro | Seat verification',Subject:'report_sha256='+report_sha256,Keywords:JSON.stringify({...chain,location:undefined})}});
  const bytes=[];
  const complete=new Promise((resolve,reject)=>{
    doc.on('data',x=>bytes.push(x)).on('end',()=>resolve(Buffer.concat(bytes))).on('error',reject);
  });
  function write(text,x,y,w,size=10,color='#152c44',rtl=false){
    const label=String(text||'--').replace(/[\r\n\u202a-\u202e\u2066-\u2069]/g,' ');
    doc.fillColor(color).fontSize(size);
    if(rtl&&/[\u0600-\u06ff]/.test(label)){
      let cursor=x+w;
      for(const word of label.trim().split(/\s+/)){
        doc.font(/[\u0600-\u06ff]/.test(word)?arabic:'Helvetica');
        const width=doc.widthOfString(word);
        if(cursor-width<x){doc.font('Helvetica').text('...',x,y+size/2,{lineBreak:false});break}
        cursor-=width;
        doc.text(word,cursor,y+(/[\u0600-\u06ff]/.test(word)?0:size*.65),{lineBreak:false});
        cursor-=size*.28;
      }
      return;
    }
    doc.font('Helvetica').text(label,x,y,{width:w,height:26,ellipsis:true,lineBreak:false});
  }
  const ink='#152c44',teal='#106e68',muted='#406580';
  const ar=(label,y,size=11,color=ink,x=35,w=517)=>write(label,x,y,w,size,color,true);
  const both=(value,y)=>{
    write(stamp(value),43,y,153,10);
    write(riyadh(value),208,y,156,10,teal);
  };
  doc.rect(0,0,596,99).fill('#10273d');
  write('ADVANCED PRO   /   LOGIN RECORD',33,25,287,12,'white');
  ar('سجل الدخول والمقعد',8,19,'white');
  write(id,33,52,320,10,'#90ded6');
  write('ISSUED   '+stamp(Date.now())+' UTC',33,75,320,9,'white');
  ar('طلب رقم '+seat.order_number+'   •   المقعد '+seat.profile_number,53,12,'white',315,237);
  ar(seat.customer_name,103,12,ink,275,277);
  write('ASSIGNED   '+stamp(seat.assigned_at)+' UTC',34,108,235,9,muted);
  write('ENTRY   '+(seat.entry_rank||'--')+'     /     FIRST   '+stamp(seat.first_entry)+' UTC',34,125,285,8,muted);
  write('UTC',43,152,145,10,muted);
  write('Asia/Riyadh   /   UTC+03',208,152,164,10,teal);
  ar('التسلسل الزمني',136,14,teal);
  const row=(n,label,y,h,time)=>{
    doc.roundedRect(31,y,533,h,7).fill(n===5?'#e3f4ef':'#f0f5f8');
    doc.circle(542,y+21,12).fill(teal);
    write('0'+n,536,y+17,18,10,'white');
    ar(label,y+4,12,ink,354,164);
    both(time,y+17);
  };
  row(1,'فتح الخزنة',174,68,chain.vault_opened_at);
  write('ap_device    '+(chain.browser_ref||'--'),43,218,235,9,muted);
  ar(chain.location||'الموقع غير متاح',204,10,muted,270,248);
  row(2,'اعتماد الجهاز',249,82,chain.declaration_locked_at);
  ar([seat.declared_device_category,seat.declared_device_normalized].filter(Boolean).join(' / '),279,10,muted,43,475);
  ar(chain.declaration_locked_at?'التصريح مقفل · طلب التعديل مرفوض 409':'وقت القفل غير مسجّل',300,9,teal,43,475);
  row(3,'طلب الكود',338,64,chain.session_intent_at);
  write('SESSION   '+(chain.session_ref||'--')+'      /      PROOF   '+(chain.proof_ref||'--'),43,381,489,9,muted);
  row(4,'وصول رسالة الكود',409,108,chain.otp_received_at);
  both(chain.otp_delivered_at,454);
  ar('تسليم الكود للعرض',441,11,muted,350,168);
  both(chain.otp_expires_at,486);
  ar('انتهاء صلاحية الكود',473,11,muted,350,168);
  row(5,'حالة الإقفال',524,91,chain.confirmed_at);
  write(chain.status,43,568,255,10,teal);
  ar(({MATCH:'تطابق إشعار الدخول مع الجلسة',code_confirmed_and_logged:'انتهت المهلة دون تعارض بعد فحص البريد',
    CONFLICT:'تعارض يستدعي المراجعة',UNVERIFIED:'لم يكتمل التحقق من الدخول'})[chain.status],554,10,teal,248,270);
  const detail=chain.status==='MATCH'?'استند التأكيد إلى إشعار كرانشي المطابق للجلسة':
    chain.status==='code_confirmed_and_logged'?'الإقفال بانتهاء المهلة لا يثبت استخدام الكود داخل التطبيق':
    'تُعرض بيانات النظامين للمقارنة ولا تُثبت نجاح الدخول';
  ar(detail,578,9,muted,43,475);
  both(chain.imap_last_checked_at,638);
  ar('آخر فحص بريد ناجح',625,11,teal);
  write('VIEWER OS    '+(chain.viewer_os||'--'),43,669,151,9,ink);
  write('NOTICE OS    '+(chain.notice_os||'--'),208,669,154,9,ink);
  ar(chain.platform_delta_noted?'اختلاف النظام':chain.viewer_os&&chain.notice_os?'نفس النظام':'المقارنة غير متاحة',657,10,muted,362,191);
  doc.moveTo(32,690).lineTo(563,690).strokeColor('#bfd5dc').stroke();
  write('CMS    /    PKCS#12     •     report_sha256',156,716,392,10,teal);
  write(report_sha256,156,739,396,9,ink);
  ar('امسح الرمز لمطابقة السجل وتحقق من توقيع الملف الأصلي',754,10,teal,156,397);
  ar('توقيت الرياض في العمود الأوسط والتوقيت العالمي على اليسار',779,9,muted,156,397);
  doc.image(qr,32,703,{width:112});
  let y=0,page=1;
  const heading=()=>{
    write('DEVICE HISTORY   /   '+events.length+' EVENTS',32,y,240,11,'#106e68');
    write('سجل الجهاز والجلسات',252,y-9,180,12,'#106e68',true);
    write('PAGE   '+page,470,y,90);y+=27;
  };
  function nextPage(){
    doc.addPage(); page++;y=38;
    write('ADVANCED PRO    /    #'+seat.order_number+'    /    SEAT '+seat.profile_number+'    /    UTC',32,y,520,12);
    y+=34;
  }
  nextPage();
  for(const c of confirmations.slice().reverse()){
    if(y+148>710)nextPage();
    doc.roundedRect(30,y,535,140,9).fill('#e3f4ef');
    write('CRUNCHYROLL   /   LOGIN NOTICE',46,y+15,266,11,'#106e68');
    write('بيانات إشعار الدخول',315,y+5,231,14,'#106e68',true);
    const field=(label,v,dy)=>{
      write(label,356,y+dy,190,10,'#406580',true);
      const ar=/[\u0600-\u06ff]/.test(v);
      write(v||'--',48,y+dy+(ar?0:7),300,10,'#152c44',ar);
    };
    field('الجهاز وفق إشعار كرانشي',c.device,32);
    field('الموقع وفق إشعار كرانشي',c.location,52);
    field(c.login?'وقت الدخول وفق كرانشي':'وقت تسجيل التأكيد بالبوابة',stamp(c.login||c.recorded)+' UTC',72);
    field('وقت الخروج وفق الفحص اليدوي',c.logout?stamp(c.logout)+' UTC':'غير مسجل',92);
    field('وقت فحص الإدارة',c.checked?stamp(c.checked)+' UTC':'لم يسجل فحص',112);
    y+=154;
  }
  if(y+125>712)nextPage();
  heading();
  const decisions={vault_opened:'فتح الخزنة',declaration_locked:'تثبيت تصريح الجهاز',first_device_claimed:'تسجيل الجهاز الأول',trusted_strict_browser:'دخول من المتصفح الموثّق',
    session_intent:'طلب رمز الدخول',busy_intent:'تداخل مع طلب آخر',cancelled_intent:'طلب ملغى',
    blocked_missing_browser_binding:'حجب لغياب توثيق المتصفح',blocked_strict_hardware:'حجب لاختلاف الجهاز',
    blocked_existing_lock:'حجب بسبب قفل سابق',self_transfer:'نقل الجهاز',trusted_exact:'تطابق الجهاز'};
  for(const e of events){
    if(y+96>712){nextPage();heading()}
    doc.roundedRect(30,y,535,91,5).fill('#f0f5f8');
    write(stamp(e.occurred_at)+' UTC',42,y+8,170,10);
    write(e.decision,212,y+8,194,9,'#106e68');
    write(decisions[e.decision]||'حدث جهاز',390,y,159,10,'#106e68',true);
    write(e.device_name,42,y+25,330,10,'#152c44',/[\u0600-\u06ff]/.test(e.device_name));
    write([e.country_code,e.city_name].filter(Boolean).join(' / '),388,y+25,160,10,'#152c44',/[\u0600-\u06ff]/.test(e.city_name));
    if(e.session_intent_at){
      const {confirmation,receipt}=evidenceTiming(e);
      write('INTENT '+stamp(e.session_intent_at)+'   MAIL '+stamp(e.mail_received_at)+'   DELTA '+(confirmation??'--')+' s'+
        (receipt===null?'':'   OTP DELTA '+receipt+' s'),42,y+43,510,8);
    }
    else write('CONFIDENCE   '+(e.confidence??'--'),42,y+43,190,9);
    if(!e.session_intent_at)write('سجل وصول الجهاز إلى البوابة',236,y+38,311,10,'#406580',true);
    if(e.verdict)write([e.verdict,e.decision_reason].filter(Boolean).join('  /  '),42,y+59,500,9);
    write('EVENT '+e.id+(e.linked_event_id?'    MAIL REF '+e.linked_event_id:''),42,y+74,505,8);
    y+=99;
  }
  write('التطابق يخص الجلسة المسجلة ولا يثبت هوية الشخص وحده',32,730,530,10,'#406580',true);
  write('تحقق من توقيع الملف وشهادة الموقّع قبل الاعتماد على السجل',32,756,530,11,'#106e68',true);
  write('Verify the embedded digital signature and signer certificate. Appendix dates are UTC.',32,786,530,10);
  pdfkitAddPlaceholder({pdf:doc,reason:'Account seat record',name:'Advanced Pro',location:'Portal',contactInfo:'',signatureLength:16384});
  doc.end();
  const signer=new P12Signer(Buffer.from(process.env.PROOF_P12_BASE64,'base64'),{passphrase:process.env.PROOF_P12_PASSWORD});
  return new SignPdf().sign(await complete,signer);
}
