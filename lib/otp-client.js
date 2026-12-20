import { bindingHeaders } from './device-bind-client.js';

export function mountOtp(fields,token,details,copy,freeze,gate=()=>false,deviceCategory=()=>null) {
  const panel=fields.querySelector('[data-otp-panel]');
  const get=name=>panel.querySelector('[data-'+name+']');
  const button=get('request'), notice=get('notice'), progress=get('progress'), value=get('value');
  let generation=0, tick, timer, expiry=0, busy=false, state='locked';
  get('warning').hidden=details.allow_browser_login;
  const quota=data=>{get('quota').textContent=data.primary_login_used ? 'محاولة التصفير: '+(data.reset_login_used?'مستهلكة (0/1)':'متاحة (1/1)') : 'دخول أساسي واحد + محاولة تصفير واحدة على نفس الجهاز'};
  quota(details);
  const stop=()=>{
    generation++;
    clearInterval(tick);clearTimeout(timer);
    value.textContent=notice.textContent='';
    get('result').hidden=progress.hidden=true;
    button.disabled=false;busy=false;
  };
  const draw=(end,label)=>{
    const left=Math.max(0,Math.ceil((end-Date.now())/1000));
    progress.value=Math.min(300,left);
    get('badge').textContent=left?label+' • '+String(Math.floor(left/60)).padStart(2,'0')+':'+String(left%60).padStart(2,'0'):'انتهت مهلة 5 دقائق';
    if(!left){clearInterval(tick);tick=null; if(state==='waiting')run('poll',generation)}
  };
  const run=async(action,id)=>{
    if(id!==generation||!gate())return;
    if(action==='poll' && document.hidden){
      timer=setTimeout(()=>run(action,id),1000);
      return;
    }
    try{
      const headers=await bindingHeaders(token,{'content-type':'application/json'});
      if(id!==generation)return;
      const response=await fetch('/api/public/track?_route='+action+'-otp&token='+encodeURIComponent(token),
        {method:'POST',headers,body:JSON.stringify({device_category:deviceCategory(),reset_confirmed:action==='request'&&Boolean(get('reset-confirm')?.querySelector('input')?.checked)}),cache:'no-store',signal:AbortSignal.timeout(9000)});
      const data=await response.json();
      if(id!==generation)return;
      quota(data);
      if(data.status==='locked'||data.code==='VAULT_OR_DEVICE_NOT_VERIFIED'||data.status==='consent_required'){
        stop();state='locked';get('badge').textContent='بانتظار فتح الخزنة';notice.textContent='1. فتح الخزنة والموافقة على الإقرار\n2. اعتماد جهاز المشاهدة';button.disabled=true;return;
      }
      if(data.status==='frozen'){clearInterval(tick);clearTimeout(timer);state='blocked_forbidden';panel.dataset.state=state;get('badge').textContent='تم تجميد الاشتراك';get('result').hidden=true;progress.hidden=true;notice.textContent=data.message;button.disabled=true;return}
      state=data.status;
      get('badge').textContent={ready_primary:'جاهز للاستلام',waiting:'بانتظار الكود',revealed:'تم التحقق ✓',busy_lock:'الحساب مشغول مؤقتاً',expired_retryable:'انتهت مهلة 5 دقائق',expired_cooldown:'يرجى المحاولة لاحقاً',login_confirmed_reset_available:'تم تسجيل الدخول ✓',login_confirmed_final:'تم الدخول • مكتمل',blocked_browser:'تم حجب الكود',blocked_device_mismatch:'تم حجب الكود',blocked_forbidden:'تم تجميد الاشتراك'}[state]||'استلام كود الدخول';
      panel.dataset.state=state;
      get('reset-confirm').hidden=state!=='login_confirmed_reset_available'&&state!=='reset_confirmation_required';
      if(state==='login_confirmed_reset_available'||state==='login_confirmed_final'){
        clearInterval(tick);clearTimeout(timer);progress.hidden=true;get('result').hidden=true;
        notice.textContent='تم تأكيد دخولك بنجاح · '+[data.reported_device_os,data.reported_location,data.confirmed_at].filter(Boolean).join(' • ')+' · تم إغلاق النافذة وحرق الكود تلقائياً';
        button.textContent=state==='login_confirmed_final'?'اكتمل الدخول على جهازك المعتمد':'سُجّل خروجي — استخدام محاولة التصفير الوحيدة';button.disabled=state==='login_confirmed_final';return;
      }
      if(data.status==='waiting'){
        if(!expiry){
          expiry=Date.now()+(Date.parse(data.expires_at)-Date.parse(data.server_now)||data.seconds*1000);
          progress.hidden=false;
          notice.classList.remove('otp-denied');
          notice.textContent='اطلب الكود الآن من Crunchyroll، ثم ارجع إلى هذه الصفحة.';
          tick=setInterval(()=>draw(expiry,'بانتظار الكود'),1000);
        }
        button.disabled=false;button.textContent='تحديث الحالة';
        timer=setTimeout(()=>run('poll',id),3000);
        return;
      }
      clearInterval(tick);
      if(data.otp_code){
        value.textContent=data.otp_code;
        get('result').hidden=false;
        notice.textContent='انسخ الكود الآن. يُعرض مرة واحدة فقط.';
        get('metadata').textContent=[data.reported_device_os,data.reported_location,'بانتظار تأكيد الدخول'].filter(Boolean).join(' • ');
        button.disabled=true;button.textContent='بانتظار تأكيد الدخول';
        timer=setTimeout(()=>run('poll',id),3000);
        return;
      }
      progress.hidden=true;
      notice.textContent=data.message||'تعذّر استلام الكود. أعد فتح الخزنة.';
      notice.classList.toggle('otp-denied',data.status==='blocked_forbidden');
      if(state==='expired_retryable'){button.textContent='إعادة فتح نافذة (5 دقائق)';button.disabled=false;return}
      if(state==='ready_primary'){button.textContent='فتح نافذة استلام الكود (5 دقائق)';button.disabled=false;return}
      if(state==='busy_lock'){button.disabled=true;timer=setTimeout(()=>run('poll',id),Math.max(1000,(data.retry_after_seconds||3)*1000));return}
      if(state==='expired_cooldown'||state==='login_confirmed_final'){button.disabled=true;return}
      if(data.retry_after_seconds){
        const end=Date.now()+data.retry_after_seconds*1000;
        tick=setInterval(()=>draw(end,'انتظر'),500);
      } else {
        button.disabled=false;
        button.textContent='استلام كود الدخول';
      }
    }catch{
      if(id!==generation)return;
      if(action==='poll' && Date.now()<expiry){timer=setTimeout(()=>run('poll',id),3000);return}
      stop();notice.textContent='تعذّر الاتصال. حاول مجدداً.';
      button.textContent='استلام كود الدخول';
    }
  };
  stop();
  panel.dataset.state=gate()?'ready_primary':'locked';
  get('badge').textContent=gate()?'جاهز للاستلام':'بانتظار فتح الخزنة';
  notice.textContent=gate()?'الدخول عبر تطبيق Crunchyroll الرسمي فقط — المتصفح محجوب تلقائياً':'1. فتح الخزنة والموافقة على الإقرار\n2. اعتماد جهاز المشاهدة';
  button.disabled=!gate();button.textContent=gate()?'فتح نافذة استلام الكود (5 دقائق)':'مقفل لحين اعتماد الجهاز';
  if(gate())run('poll',generation);
  button.onclick=()=>{if(!gate()||busy)return;if(state==='waiting'){run('poll',generation);return}if(state==='login_confirmed_reset_available'&&!get('reset-confirm').querySelector('input').checked){get('reset-confirm').hidden=false;notice.textContent='أكّد استخدام محاولة التصفير الوحيدة على نفس جهازك.';return}stop();expiry=0;busy=true;button.disabled=true;button.textContent='جارٍ فتح النافذة…';run('request',generation)};
  get('copy-code').onclick=event=>copy(value.textContent,event.currentTarget);
  return stop;
}
