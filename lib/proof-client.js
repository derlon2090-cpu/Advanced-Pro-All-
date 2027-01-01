import { bindingHeaders } from './device-bind-client.js';

export async function challenge(token) {
  const headers=await bindingHeaders(token,{'content-type':'application/json'});
  const response=await fetch('/api/public/track?_route=proof-challenge&token='+encodeURIComponent(token),{method:'POST',headers,body:'{}',cache:'no-store'});
  if(!response.ok)throw Error('أعد فتح الطلب من جهازك الموثّق.');
  return response.json();
}

export function addReportButton(container,token){
  if(!container||container.querySelector('[data-download-proof]'))return;
  const button=document.createElement('button'),status=document.createElement('small');
  button.type='button';button.className='soft';button.dataset.downloadProof='1';
  const isRecord=container.hasAttribute('data-login-record');
  if(!isRecord)button.style.cssText='padding:9px 14px;border-radius:10px;border:1px solid #428581;background:#123e49;color:white;font:inherit;cursor:pointer';
  button.textContent='تحميل سجل الدخول الكامل (PDF موقّع)';
  status.setAttribute('role','status');
  button.onclick=async()=>{
    button.disabled=true;status.textContent=' جارٍ تجهيز التقرير…';
    try{
      const {ticket}=await challenge(token);
      const headers=await bindingHeaders(token,{'content-type':'application/json'});
      const res=await fetch('/api/public/track?_route=order-proof&token='+encodeURIComponent(token),{
        method:'POST',headers,body:JSON.stringify({ticket}),cache:'no-store'});
      if(!res.ok)throw Error((await res.json()).message||'تعذر التحقق من الجلسة.');
      const file=await res.blob();
      if(file.type.split(';')[0]!=='application/pdf'||await file.slice(0,5).text()!=='%PDF-')
        throw Error('لم يكتمل تجهيز ملف السجل. أعد المحاولة.');
      if(!button.isConnected||container.hidden)return;
      const link=document.createElement('a');
      link.href=URL.createObjectURL(file);link.download='order-seat.pdf';link.click();
      setTimeout(()=>URL.revokeObjectURL(link.href),30000);
      status.textContent='تحقّق من شهادة الموقّع داخل قارئ PDF.';
    }catch(error){status.textContent=error.message}finally{button.disabled=false}
  };
  container.append(button,status);
}

export function mountLoginRecord(container,token,initial,onConfirmed=()=>{},onStatus=()=>{}){
  if(!initial||!container.isConnected)return ()=>{};
  const box=document.createElement('section'),title=document.createElement('strong'),note=document.createElement('span');
  box.style.cssText='display:grid;gap:10px;padding:18px;background:linear-gradient(145deg,#163436,#101d2e);border:1px solid #38635e;border-radius:18px;color:#85efc9;text-align:right;line-height:1.65';
  box.setAttribute('aria-label','الخطوة الثالثة · سجل استلام الكود');
  title.setAttribute('role','status');
  note.style.cssText='font-variant-numeric:tabular-nums;color:#b5e6d9';
  box.append(title,note);container.append(box);
  addReportButton(box,token);
  let timer;
  const stop=()=>{clearTimeout(timer);box.remove();onStatus(null)};
  function receipt(){
    title.textContent='تم تأكيد الاستلام';
    note.textContent='الخطوة الثالثة مكتملة. سجل الاستلام متاح للتحميل.';
    onStatus(null);
    onConfirmed('receipt');
  }
  function render(data){
    if(!box.isConnected)return;
    if(['code_confirmed_and_logged','confirmation_pending'].includes(data.status))return receipt();
    if(data.status==='login_confirmed'){
      onConfirmed('login_confirmed');
      title.textContent='تم تأكيد وصول الكود والدخول';
      note.textContent='يمكنك مراجعة سجل الدخول والمقعد.';
      return;
    }
    if(data.status==='confirmation_conflict'){
      title.textContent='تعارض في سجل الدخول';
      note.textContent='تواصل مع الدعم لمراجعة الجلسة.';
      return;
    }
    if(data.status!=='revealed')return stop();
    title.textContent=data.otp_delivered_at?'تم تأكيد الكود':'الخطوة الثالثة · استلام الكود';
    const end=Date.now()+Date.parse(data.otp_expires_at)-Date.parse(data.server_now);
    const draw=()=>{
      if(!box.isConnected)return;
      const left=Math.ceil((end-Date.now())/1000);
      if(left>0){
        note.textContent='ينتهي خلال '+[Math.floor(left/60),left%60].map(n=>String(n).padStart(2,'0')).join(':');
        timer=setTimeout(draw,Math.min(1000,end-Date.now()));
      }else{
        if(Number.isFinite(end)&&data.otp_delivered_at)receipt();
        else note.textContent='راجع سجل الاستلام.';
      }
    };
    draw();
  }
  render(initial);
  return stop;
}
