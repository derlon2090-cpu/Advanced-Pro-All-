import { bindingHeaders } from './device-bind-client.js';

export function mountOtp(fields,token,details,copy,freeze,gate=()=>false,deviceCategory=()=>null,onMatch=()=>{}) {
  const panel=fields.querySelector('[data-otp-panel]');
  const get=name=>panel.querySelector('[data-'+name+']');
  const button=get('request'), notice=get('notice'), progress=get('progress'), value=get('value');
  let generation=0, tick, timer, expiry=0, busy=false, state='locked';
  const form=get('reset-form'),proofInput=get('proof-input'),proofError=get('proof-error');
  const approvalConsent=get('reset-approval-consent'), approvalCheck=approvalConsent.querySelector('input');
  approvalCheck.onchange=()=>{if(state==='reset_approved_ready')button.disabled=!approvalCheck.checked};
  let proof=null, proofUrl='', proofVersion=0;
  const error=message=>{proofError.textContent=message;proofError.hidden=!message};
  const updateProof=()=>{
    get('reset-submit').disabled=!proof||busy;
    get('proof-thumb').hidden=!proof;get('proof-size').hidden=!proof;get('proof-remove').hidden=!proof;
    get('proof-label').textContent=proof?'تم إرفاق الإثبات ✓':'صورة إثبات (إجباري)';
    get('proof-pick').textContent=proof?'استبدال':'رفع صورة';
    if(proof){get('proof-thumb').src=proofUrl;get('proof-size').textContent=Math.ceil(proof.size/1024)+' KB'}
  };
  const compress=async file=>{
    if(!['image/jpeg','image/png','image/webp'].includes(file.type))throw Error('اختر صورة JPEG أو PNG أو WebP فقط.');
    const bitmap=await createImageBitmap(file);
    try{
      const factor=Math.min(1,1280/Math.max(bitmap.width,bitmap.height));
      let width=Math.max(1,Math.round(bitmap.width*factor)),height=Math.max(1,Math.round(bitmap.height*factor));
      for(let scale=1;scale>=.35;scale*=.8){
        const canvas=document.createElement('canvas');canvas.width=Math.max(1,Math.round(width*scale));canvas.height=Math.max(1,Math.round(height*scale));
        canvas.getContext('2d').drawImage(bitmap,0,0,canvas.width,canvas.height);
        for(const mime of ['image/webp','image/jpeg'])for(const quality of [.8,.68,.55,.42]){
          const blob=await new Promise(resolve=>canvas.toBlob(resolve,mime,quality));
          if(blob?.type===mime&&blob.size<=400*1024)return blob;
        }
      }
      throw Error('تعذّر ضغط الصورة إلى أقل من 400 KB. اختر لقطة أصغر.');
    }finally{bitmap.close()}
  };
  const chooseProof=async file=>{
    if(!file)return;
    const version=++proofVersion;error('');get('proof-pick').disabled=true;get('proof-pick').textContent='جارٍ التجهيز…';
    try{
      const compressed=await compress(file);if(version!==proofVersion)return;
      if(proofUrl)URL.revokeObjectURL(proofUrl);
      proof=compressed;proofUrl=URL.createObjectURL(compressed);updateProof();
    }catch(e){if(version===proofVersion)error(e.message||'تعذّر تجهيز الصورة.')}
    finally{if(version===proofVersion){get('proof-pick').disabled=false;updateProof()}}
  };
  get('proof-pick').onclick=()=>proofInput.click();
  proofInput.onchange=()=>{chooseProof(proofInput.files?.[0]);proofInput.value=''};
  get('proof-remove').onclick=()=>{proofVersion++;proof=null;if(proofUrl)URL.revokeObjectURL(proofUrl);proofUrl='';error('');updateProof()};
  form.onpaste=event=>{const file=Array.from(event.clipboardData?.files||[]).find(item=>item.type.startsWith('image/'));if(file){event.preventDefault();chooseProof(file)}};
  get('proof-thumb').onclick=()=>{get('proof-dialog').querySelector('img').src=proofUrl;get('proof-dialog').showModal()};
  get('proof-dialog').querySelector('button').onclick=()=>get('proof-dialog').close();
  get('reset-back').onclick=()=>{form.hidden=true;button.hidden=false;state='login_confirmed_reset_available';panel.dataset.state=state};
  const showResetForm=()=>{form.hidden=false;button.hidden=true;notice.textContent='أرفق لقطة لتسجيل الخروج أو معلومات جهازك.';panel.dataset.state='reset_form';updateProof()};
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
      timer=setTimeout(()=>run(action,id),20000);
      return;
    }
    try{
      const headers=await bindingHeaders(token,{'content-type':'application/json'});
      if(id!==generation)return;
      const route=action==='submit'?'submit-otp-reset':action+'-otp';
      const payload=action==='submit'?{device_name:form.elements.device_name.value,os_version:form.elements.os_version.value,whatsapp_phone:form.elements.whatsapp_phone.value,proof_image:await new Promise(resolve=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.readAsDataURL(proof)}),reset_confirmed:true}:{device_category:deviceCategory(),reset_confirmed:action==='request'&&approvalCheck.checked};
      const response=await fetch('/api/public/track?_route='+route+'&token='+encodeURIComponent(token),
        {method:'POST',headers,body:JSON.stringify(payload),cache:'no-store',signal:AbortSignal.timeout(12000)});
      const data=await response.json();
      if(id!==generation)return;
      if(!response.ok&&data.code){if(action==='submit'){error(data.code==='PROOF_IMAGE_REQUIRED'?'صورة الإثبات إجبارية.':data.code==='IMAGE_TOO_LARGE'?'الصورة كبيرة جداً.':'تعذّر إرسال الطلب. راجع البيانات وحاول مجدداً.');busy=false;updateProof();return}}
      if(data.primary_login_used!==undefined)quota(data);
      if(data.status==='locked'||data.code==='VAULT_OR_DEVICE_NOT_VERIFIED'||data.status==='consent_required'){
        stop();state='locked';get('badge').textContent='بانتظار فتح الخزنة';notice.textContent='1. فتح الخزنة والموافقة على الإقرار\n2. اعتماد جهاز المشاهدة';button.disabled=true;return;
      }
      if(data.status==='frozen'){clearInterval(tick);clearTimeout(timer);state='blocked_forbidden';panel.dataset.state=state;get('badge').textContent='تم تجميد الاشتراك';get('result').hidden=true;progress.hidden=true;notice.textContent=data.message;button.disabled=true;return}
      if(!data.otp_code){value.textContent='';get('result').hidden=true}
      if(state!==data.status){
        const matched=data.otp_code || ['login_confirmed_reset_available','login_confirmed_final'].includes(data.status);
        if(matched) onMatch();
        if(matched || ['blocked','blocked_browser','device_mismatch_otp'].includes(data.status))
          window.dispatchEvent(new Event('session-log-refresh'));
      }
      state=data.status;
      approvalConsent.hidden=state!=='reset_approved_ready';
      get('badge').textContent={ready_primary:'جاهز للاستلام',waiting:'بانتظار الكود',revealed:'تم التحقق ✓',busy_lock:'الحساب مشغول مؤقتاً',expired_retryable:'انتهت مهلة 5 دقائق',expired_cooldown:'يرجى المحاولة لاحقاً',login_confirmed_reset_available:'تم تسجيل الدخول ✓',login_confirmed_final:'تم الدخول • مكتمل',reset_pending_admin:'بانتظار مراجعة الإدارة',reset_approved_ready:'تمت الموافقة على التصفير ✓',reset_rejected:'تعذّر قبول التصفير',reset_approval_expired:'انتهت صلاحية الموافقة',blocked_browser:'تم حجب الكود',blocked_device_mismatch:'تم حجب الكود',blocked_forbidden:'تم تجميد الاشتراك'}[state]||'استلام كود الدخول';
      panel.dataset.state=state;
      if(['reset_pending_admin','pending_admin','reset_approved_ready','reset_rejected','reset_approval_expired'].includes(state)){
        form.hidden=true;button.hidden=state!=='reset_approved_ready';clearInterval(tick);clearTimeout(timer);progress.hidden=true;get('result').hidden=true;
        notice.textContent=state==='reset_approved_ready'?'تمت إزالة جهازك القديم وتفعيل محاولة التصفير الوحيدة — صالحة لمدة 24 ساعة':state==='reset_rejected'?'رُفض الطلب: '+(data.reason||'تواصل مع الإدارة.'):state==='reset_approval_expired'?'انتهت صلاحية الموافقة. تواصل مع الإدارة.':'تم استلام طلب التصفير الوحيد بنجاح. '+[data.device_name,data.os_version,data.whatsapp_phone].filter(Boolean).join(' • ')+(data.proof_image_attached?' · صورة الإثبات مرفقة ✓':'')+' · جارٍ مراجعة الإدارة.';
        button.textContent='فتح نافذة كود التصفير (5 دقائق)';button.disabled=state!=='reset_approved_ready'||!approvalCheck.checked;
        if(state==='reset_pending_admin'||state==='pending_admin')timer=setTimeout(()=>run('poll',id),20000);
        busy=false;return;
      }
      if(state==='login_confirmed_reset_available'||state==='login_confirmed_final'){
        clearInterval(tick);clearTimeout(timer);progress.hidden=true;get('result').hidden=true;form.hidden=true;button.hidden=false;
        notice.textContent='تم تأكيد دخولك بنجاح · '+[data.reported_device_os,data.reported_location,data.confirmed_at].filter(Boolean).join(' • ')+' · تم إغلاق النافذة وحرق الكود تلقائياً';
        button.textContent=state==='login_confirmed_final'?'اكتمل الدخول على جهازك المعتمد':'سُجّل خروجي — طلب التصفير الوحيد (1/1)';button.disabled=state==='login_confirmed_final';return;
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
      if(action==='submit'){busy=false;updateProof();error('تعذّر الاتصال. حاول إرسال الطلب مجدداً.');return}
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
  button.onclick=()=>{if(!gate()||busy)return;if(state==='waiting'){run('poll',generation);return}if(state==='login_confirmed_reset_available'){showResetForm();return}stop();expiry=0;busy=true;button.disabled=true;button.textContent='جارٍ فتح النافذة…';run('request',generation)};
  form.onsubmit=event=>{event.preventDefault();if(busy)return;if(!proof){error('صورة الإثبات إجبارية.');return}if(!form.reportValidity())return;busy=true;updateProof();error('');run('submit',generation)};
  get('copy-code').onclick=event=>copy(value.textContent,event.currentTarget);
  return stop;
}
