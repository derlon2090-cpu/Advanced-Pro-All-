import { bindingHeaders } from './device-bind-client.js';

export function mountOtp(fields,token,details,copy,freeze,gate=()=>false,deviceCategory=()=>null,onMatch=()=>{}) {
  const panel=fields.querySelector('[data-otp-panel]');
  const get=name=>panel.querySelector('[data-'+name+']');
  const button=get('request'), notice=get('notice'), progress=get('progress'), value=get('value');
  let generation=0, tick, timer, expiry=0, busy=false, state='locked';
  const form=get('reset-form'),proofInput=get('proof-input'),proofError=get('proof-error');
  const approvalConsent=get('reset-approval-consent'), approvalCheck=approvalConsent.querySelector('input');
  approvalCheck.onchange=()=>{if(!approvalConsent.hidden)button.disabled=!approvalCheck.checked};
  let proof=null, proofUrl='', proofVersion=0;
  const error=message=>{proofError.textContent=message;proofError.hidden=!message};
  const updateProof=()=>{
    get('reset-submit').disabled=!proof||busy||!form.matches(':valid')||form.elements.device_name.value.trim().length<2||form.elements.os_version.value.trim().length<2;
    get('proof-thumb').hidden=!proof;get('proof-size').hidden=!proof;get('proof-remove').hidden=!proof;
    get('proof-label').textContent=proof?'تم إرفاق الإثبات ✓':'صورة إثبات (إجباري)';
    get('proof-pick').textContent=proof?'':'رفع صورة';get('proof-pick').classList.toggle('attached',!!proof);get('proof-pick').setAttribute('aria-label',proof?'استبدال الصورة':'رفع صورة');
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
  get('proof-remove').onclick=()=>{proofVersion++;get('proof-pick').disabled=false;proof=null;if(proofUrl)URL.revokeObjectURL(proofUrl);proofUrl='';error('');updateProof()};
  form.onpaste=event=>{const file=Array.from(event.clipboardData?.files||[]).find(item=>item.type.startsWith('image/'));if(file){event.preventDefault();chooseProof(file)}};
  get('proof-thumb').onclick=()=>{get('proof-dialog').querySelector('img').src=proofUrl;get('proof-dialog').showModal()};
  get('proof-dialog').querySelector('button').onclick=()=>get('proof-dialog').close();

  const name=form.elements.device_name,os=form.elements.os_version;
  const digits=text=>text.replace(/[٠-٩]/g,d=>String(d.charCodeAt(0)-1632)).replace(/٫/g,'.').trim().replace(/\s+/g,' ');
  const suggestion=get('format');
  function suggest(){
    const model=digits(name.value).replace(/^(?:apple )?(?:[اآإ]يفون|iphone)\s*/i,'Apple iPhone ')
      .replace(/برو\s*م(?:ا)?كس/g,'Pro Max').replace(/برو/g,'Pro').replace(/سامسونج/g,'Samsung').replace(/جالكسي|جالاكسي/g,'Galaxy').trim();
    let version=digits(os.value).replace(/^آي أو إس|^ios/i,'iOS').replace(/^اندرويد|^أندرويد/i,'Android');
    if(/^\d/.test(version)){
      if(/iphone/i.test(model))version='iOS '+version;
      else if(deviceCategory()==='android')version='Android '+version;
    }
    const partial=!/\d/.test(version)||/^(Apple iPhone|Samsung|هاتف|جوال)$/i.test(model);
    suggestion.hidden=!model||!version||(!partial&&model===name.value&&version===os.value);
    suggestion.querySelector('span').textContent=partial?'أدخل موديل الجهاز ورقم إصدار النظام.':'✦ المنسّق: '+model+' • '+version;
    get('apply').hidden=partial||model.length>60||version.length>20;
    get('apply').onclick=()=>{name.value=model;os.value=version;suggestion.hidden=true;updateProof()};
  }
  get('keep').onclick=()=>{suggestion.hidden=true};
  form.oninput=e=>{
    if(e.target===name||e.target===os)suggest();
    if(e.target===form.elements.whatsapp_phone)e.target.value=digits(e.target.value).replace(/\s/g,'');
    updateProof();
  };
  get('proof-thumb').onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();get('proof-thumb').click()}};
  const badge=get('badge'),footer=get('quota'),sync=get('sync'),refresh=get('refresh');
  const closeWindow=get('cancel-window'),countdown=get('code-countdown');
  let windowStart=null,codeTick,deadline=0;
  const clock=n=>String(Math.floor(n/60)).padStart(2,'0')+':'+String(n%60).padStart(2,'0');
  const email=fields.querySelector('[data-copy="accountEmail"]');
  const titles={
    locked:'بانتظار فتح الخزنة',ready_primary:'جاهز للاستلام',waiting:'بانتظار الكود',revealed:'تم التحقق',
    busy_lock:'الحساب مشغول مؤقتاً',expired_retryable:'انتهت مهلة 3 دقائق',expired_cooldown:'انتهت المحاولتان',
    login_confirmed_reset_available:'تم تسجيل الدخول',login_confirmed_reset_unavailable:'تم تسجيل الدخول',login_confirmed_final:'تم الدخول • مكتمل (0/1)',
    reset_form:'طلب تصفير وحيد (1/1)',reset_pending_admin:'بانتظار مراجعة الإدارة',reset_approved_ready:'تمت الموافقة على التصفير',
    reset_rejected:'تعذّر قبول التصفير',reset_approval_expired:'انتهت صلاحية الموافقة',
    blocked_browser:'تنبيه أمني',blocked_device_mismatch:'تنبيه أمني',blocked_country:'تنبيه أمني',blocked_forbidden:'تم تجميد الاشتراك'
  };
  let rawCode='',conceal,updatedTimer,controller,confirmed={},lastTicket={},lastRefresh=0,transientFailures=0;
  const deviceLabel=get('device')?.textContent;
  const clearCode=()=>{
    clearInterval(codeTick);deadline=0;countdown.textContent='';clearTimeout(conceal);clearTimeout(updatedTimer);rawCode=value.textContent=get('metadata').textContent='';
    get('result').hidden=get('updated').hidden=true;
  };
  const cancel=()=>{
    generation++;clearTimeout(timer);clearInterval(tick);controller?.abort();controller=null;busy=false;
    refresh.setAttribute('aria-busy','false');
  };
  const setLines=(title='',detail='',note='',bottom='')=>{
    notice.textContent=title;get('detail').textContent=detail;get('note').textContent=note;footer.textContent=bottom;
  };
  function render(next,data={}){
    const changed=next!==panel.dataset.state;
    state=panel.dataset.state=next;
    if(deviceLabel && get('device')) {
      const client=data.reported_device_os||confirmed.reported_device_os;
      get('device').textContent=client && /^(login_confirmed|reset_)/.test(state) && client!==deviceLabel
        ? 'تطبيق '+client+' ('+deviceLabel+')' : deviceLabel;
    }
    const inner=panel.querySelector('.otp-inner');
    if(changed){
      inner.classList.remove('changed');void inner.offsetWidth;inner.classList.add('changed');
      badge.textContent=titles[state]||'استلام كود الدخول';
    }
    const locked=state==='locked',waiting=state==='waiting',pending=state==='reset_pending_admin';
    closeWindow.hidden=!waiting||!data.window_started_at;
    windowStart=waiting?data.window_started_at:null;
    if(!waiting){clearInterval(tick);expiry=0}
    if(state!=='revealed')clearCode();
    if(email)email.disabled=state==='busy_lock';
    get('checklist').hidden=get('hint').hidden=!locked;
    get('warning').hidden=state!=='ready_primary'||details.allow_browser_login;
    form.hidden=state!=='reset_form';inner.hidden=!form.hidden;
    progress.hidden=sync.hidden=refresh.hidden=!waiting;
    get('review').hidden=!pending;
    get('support').hidden=!['expired_cooldown','reset_rejected','reset_approval_expired','quota'].includes(state);
    approvalConsent.hidden=!(state==='reset_approved_ready'||['expired_retryable','blocked_browser','blocked_device_mismatch','blocked_country','blocked'].includes(state)&&data.primary_login_used);
    button.hidden=true;button.disabled=false;
    const action=(label,disabled=false)=>{button.textContent=label;button.disabled=disabled;button.hidden=false};
    setLines();
    panel.dispatchEvent(new CustomEvent('otp-state',{detail:state}));
    switch(state){
      case 'locked': {
        const first=get('checklist').querySelector('span');
        first.textContent=data.open?'مكتمل ✓':'غير مكتمل';first.classList.toggle('done',!!data.open);
        get('hint').textContent=data.message||'تُفتح هذه الخطوة تلقائياً فور فتح الخزنة واعتماد جهازك';
        action('مقفل لحين اعتماد الجهاز',true);break;
      }
      case 'ready_primary':
        setLines('جاهز لاستلام الكود المباشر','افتح نافذة الاستلام أولاً، ثم اطلب الكود من التطبيق.','','تبدأ مهلة 3 دقائق عند الضغط على الزر');
        action('استلام كود الدخول المباشر',!!data.loading);break;
      case 'waiting':
        get('sync-text').textContent=details.allow_browser_login?'اطلب الكود الآن من Crunchyroll':'اطلب الكود الآن من تطبيق Crunchyroll الرسمي';
        if(data.code==='MAIL_SYNC_DELAYED')get('sync-text').textContent='تأخر فحص البريد. سنعيد الفحص تلقائيًا داخل النافذة الحالية.';
        if(changed||!expiry){
          const windowMs=Date.parse(data.expires_at)-Date.parse(data.server_now);
          expiry=Date.now()+(Number.isFinite(windowMs)?windowMs:(data.seconds??180)*1000);
          const draw=()=>{
            const left=Math.max(0,Math.ceil((expiry-Date.now())/1000));
            progress.max=data.primary_login_used?300:180;
            progress.value=Math.min(progress.max,left);
            badge.textContent='بانتظار الكود • '+String(Math.floor(left/60)).padStart(2,'0')+':'+String(left%60).padStart(2,'0');
            if(!left){clearInterval(tick);if(!busy)poll()}
          };
          tick=setInterval(draw,1000);draw();
        }
        break;
      case 'confirmation_timeout':
        badge.textContent='لم يصل تأكيد الدخول';
        setLines('انتهت مهلة التحقق من الدخول','لم نتمكن من مطابقة إشعار نجاح من Crunchyroll. إذا دخلت بالفعل، ابقَ مسجّلًا وتواصل مع الدعم.');
        get('support').hidden=false;
        break;
      case 'revealed': {
        if(!data.otp_code){clearCode();setLines('انتهت مدة عرض الكود.','ننتظر إشعار نجاح الدخول من Crunchyroll. إذا دخلت بالفعل، لا تطلب كودًا آخر.');break}
        if(rawCode&&rawCode!==data.otp_code||data.code_updated&&!rawCode){
          get('updated').hidden=false;clearTimeout(updatedTimer);updatedTimer=setTimeout(()=>get('updated').hidden=true,3500);
        }
        rawCode=data.otp_code;
        value.textContent=rawCode.slice(0,3)+' '+rawCode.slice(3);
        get('result').hidden=false;
        const remaining=Date.parse(data.reveal_expires_at)-Date.parse(data.server_now);
        const end=Date.now()+(Number.isFinite(remaining)?Math.max(0,remaining):180000);
        deadline=deadline?Math.min(deadline,end):end;
        const drawCode=()=>{
          const seconds=Math.max(0,Math.ceil((deadline-Date.now())/1000));
          countdown.textContent='صلاحية الكود '+clock(seconds);
          if(!seconds){clearCode();setLines('انتهت مدة عرض الكود.','بانتظار تأكيد الدخول')}
        };
        clearInterval(codeTick);codeTick=setInterval(drawCode,1000);drawCode();
        get('metadata').textContent=[clientLabel(data),data.reported_location,'بانتظار تأكيد الدخول'].filter(Boolean).join(' • ');
        footer.textContent='سنخفي الكود عند مطابقة إشعار نجاح الدخول من Crunchyroll أو انتهاء مدة عرضه.';
        break;
      }
      case 'expired_retryable':
        setLines('لم يصل كود من Crunchyroll خلال '+(data.primary_login_used?5:3)+' دقائق','لم تُخصم محاولتك — يمكنك فتح نافذة جديدة الآن','','المتبقي: محاولة واحدة من محاولتين');
        action('إعادة فتح نافذة ('+(data.primary_login_used?5:3)+' دقائق)',!approvalConsent.hidden&&!approvalCheck.checked);break;
      case 'expired_cooldown':
        setLines('لم يصل الكود خلال المحاولتين','تواصل مع الدعم للتحقق من طلبك.','','انتهت محاولتا اليوم');break;
      case 'login_confirmed_reset_unavailable':
        setLines('تم تأكيد دخولك إلى الحساب بنجاح','تعذّرت قراءة حالة التصفير. أعد التحقق دون طلب كود جديد.');
        action('تحديث حالة التصفير');break;
      case 'login_confirmed_reset_available':
      case 'login_confirmed_final': {
        confirmed=data;
        const final=state==='login_confirmed_final',when=Date.parse(data.confirmed_at);
        const time=Number.isFinite(when)?new Date(when).toLocaleTimeString('ar-SA-u-nu-latn',{hour:'2-digit',minute:'2-digit'}):'';
        setLines('تم تأكيد دخولك إلى الحساب بنجاح',[clientLabel(data),data.reported_location,time].filter(Boolean).join(' • '),
          final?'تم استخدام الدخول الأساسي ومحاولة التصفير الوحيدة — اشتراكك نشط على جهازك المعتمد ولا تتوفر محاولات أو مقاعد إضافية':'تم إغلاق النافذة وحرق الكود تلقائياً لحماية حسابك',
          final?'لا تحتاج كوداً جديداً ما لم تسجّل خروجك':'المحاولة الوحيدة المتاحة • لا تتوفر مقاعد إضافية');
        if(!final)action('سُجّل خروجي — طلب التصفير الوحيد (1/1)');
        break;
      }
      case 'reset_form':updateProof();break;
      case 'reset_pending_admin': {
        const d={...lastTicket,...data};
        const summary=['الجهاز: '+(d.device_name||'—'),'الإصدار: '+(d.os_version||'—')].join(' • ')+'\nواتساب الإشعار: '+(d.whatsapp_phone||'—')+(d.proof_image_attached?' • صورة الإثبات مرفقة ✓':'');
        setLines('تم استلام طلب التصفير الوحيد بنجاح',summary,'جارٍ مراجعة طلبك لإزالة الجلسة القديمة وتفعيل نافذة الكود.');break;
      }
      case 'reset_approved_ready':
        setLines('تمت إزالة جهازك القديم وتفعيل محاولة التصفير الوحيدة','الموافقة صالحة لمدة 24 ساعة — اضغط أدناه عند جاهزيتك في التطبيق','','هذه محاولة التصفير الوحيدة والأخيرة لهذا الاشتراك');
        action('فتح نافذة كود التصفير (5 دقائق)',!approvalCheck.checked);break;
      case 'reset_rejected':setLines('رُفض الطلب',data.reason||'تواصل مع الإدارة.');break;
      case 'reset_approval_expired':setLines('انتهت صلاحية الموافقة.');break;
      case 'busy_lock': {
        action('بانتظار توفر الحساب',true);
        clearInterval(tick);
        const end=Date.now()+(data.retry_after_seconds||3)*1000;
        const draw=()=>setLines('يوجد مستخدم آخر على نفس الحساب يستلم كود الدخول حالياً','متبقي '+clock(Math.max(0,Math.ceil((end-Date.now())/1000))),'سيُفعّل الزر تلقائياً فور انتهاء الاستلام. لم تُخصم أي محاولة.');
        draw();tick=setInterval(draw,1000);break;
      }
      case 'blocked_device_mismatch':
      case 'blocked_country': {
        const country=state==='blocked_country';
        setLines(country?'تعذّرت مطابقة دولة الدخول':'محاولة دخول من جهاز مختلف',
          data.message||'حُجب الكود لحماية حسابك. استخدم جهاز المشاهدة المعتمد.',
          'لم تُخصم محاولة. إذا لم تكن هذه محاولتك، تواصل مع الدعم.');
        get('support').hidden=false;
        action(country?'إعادة المحاولة من الدولة المسجّلة':'إعادة المحاولة على جهازي المعتمد',!approvalConsent.hidden&&!approvalCheck.checked);
        break;
      }
      case 'blocked_browser':
        setLines('تنبيه دخول من متصفح',data.message||'استخدم تطبيق Crunchyroll الرسمي للدخول.','إذا لم تكن هذه محاولتك، تواصل مع الدعم.');
        get('support').hidden=false;
        action('إعادة المحاولة عبر التطبيق',!approvalConsent.hidden&&!approvalCheck.checked);break;
      case 'blocked_forbidden':
        setLines(data.message||'الوصول إلى الخزنة موقوف للمراجعة.');get('support').hidden=false;break;
      default:
        setLines(data.message||'تعذّر استلام الكود. أعد فتح الخزنة.');
        if(['blocked','error'].includes(state))action('إعادة المحاولة');
    }
  }
  function clientLabel(data){
    const os=data.reported_device_os||data.verified_crunchyroll_client;
    return os?'تطبيق Crunchyroll ('+os+')':'Crunchyroll';
  }
  const poll=()=>{if(!busy){clearTimeout(timer);run('poll',generation)}};
  function schedule(ms){
    clearTimeout(timer);
    if(!document.hidden)timer=setTimeout(poll,ms);
  }
  const resume=()=>{
    if(document.hidden){clearTimeout(timer);controller?.abort()}
    else if(['waiting','revealed','reset_pending_admin','busy_lock','error'].includes(state)||state==='ready_primary'&&button.disabled)poll();
  };
  async function run(action,id){
    if(id!==generation||busy)return;
    if(!gate()&&!(['poll','cancel','request'].includes(action)&&['waiting','revealed','expired_retryable','busy_lock'].includes(state))){
      cancel();render('locked',{message:'أعد فتح الخزنة لاستكمال الطلب.'});return;
    }
    busy=true;
    const pending=new AbortController();
    controller=action==='poll'?pending:null;
    let timedOut=false;
    const timeout=setTimeout(()=>{timedOut=true;pending.abort()},action==='poll'?20000:15000);
    let failure='تعذّر الوصول للخدمة. تحقّق من الاتصال ثم أعد التحقق من حالة الطلب.';
    if(action==='submit')updateProof();
    if(action==='poll'&&state==='waiting'){lastRefresh=Date.now();refresh.setAttribute('aria-busy','true')}
    try{
      const headers=await bindingHeaders(token,{'content-type':'application/json'});
      if(id!==generation)return;
      const route=action==='submit'?'submit-otp-reset':action+'-otp';
      const payload=action==='cancel'?{window_started_at:windowStart}:action==='submit'?{device_name:form.elements.device_name.value,os_version:form.elements.os_version.value,whatsapp_phone:form.elements.whatsapp_phone.value,proof_image:await new Promise(resolve=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.readAsDataURL(proof)}),reset_confirmed:true}:{device_category:deviceCategory(),reset_confirmed:action==='request'&&approvalCheck.checked};
      if(id!==generation)return;
      const response=await fetch('/api/public/track?_route='+route+'&token='+encodeURIComponent(token),
        {method:'POST',headers,body:JSON.stringify(payload),cache:'no-store',signal:pending.signal});
      const data=await response.json().catch(()=>({}));
      if(id!==generation)return;
      if(!response.ok&&data.code){if(action==='submit'){error(data.code==='PROOF_IMAGE_REQUIRED'?'صورة الإثبات إجبارية.':data.code==='IMAGE_TOO_LARGE'?'الصورة كبيرة جداً.':'تعذّر إرسال الطلب. راجع البيانات وحاول مجدداً.');busy=false;updateProof();return}}

      if(response.status===429&&!data.status){
        const seconds=Math.max(1,Number(response.headers.get('Retry-After'))||60);
        if(!['waiting','revealed','reset_pending_admin'].includes(state)){
          render('error',{message:'طلبات متقاربة. سنعيد التحقق تلقائياً بعد '+seconds+' ثانية.'});
          button.disabled=true;
        }
        schedule(seconds*1000);return;
      }
      if(!data.status||data.status==='unavailable'){
        failure=response.status===403||response.status===401?'تعذّر التحقق من الجلسة. أعد فتح الخزنة من جهازك الموثّق.':
          'تعذّر تحميل حالة الطلب من الخادم. أعد التحقق دون طلب كود جديد.';
        throw Error('unavailable');
      }
      transientFailures=0;
      let next=data.otp_code?'revealed':data.status;
      if(next==='pending_admin')next='reset_pending_admin';
      if(next==='approved_ready')next='reset_approved_ready';
      if(next==='rejected')next='reset_rejected';
      if(next==='device_mismatch_otp')next='blocked_device_mismatch';
      if(next==='consent_required'||data.code==='VAULT_OR_DEVICE_NOT_VERIFIED')next='locked';
      if(next==='frozen')next='blocked_forbidden';
      if(next==='expired_retryable'&&data.empty_window_retries>=2)next='expired_cooldown';
      if(state!==data.status || (rawCode && data.otp_code && rawCode!==data.otp_code)){
        const matched=data.otp_code || next.startsWith('login_confirmed');
        if(matched) onMatch();
        if(matched || ['blocked','blocked_browser','blocked_country','blocked_device_mismatch'].includes(next))
          window.dispatchEvent(new Event('session-log-refresh'));
      }
      render(next,data);
      if(['waiting','revealed'].includes(next))schedule(3000);
      if(next==='reset_pending_admin')schedule(20000);
      if(next==='busy_lock')schedule(Math.min(3,Math.max(1,data.retry_after_seconds||3))*1000);
    }catch{
      if(id!==generation||(pending.signal.aborted&&!timedOut))return;
      if(action==='submit'){error('لم نتلقّ تأكيد الحفظ. أعد التحقق من الطلب قبل الإرسال مجددًا.');return}
      if(timedOut)failure='تأخر رد الخادم. سنعيد التحقق من حالة الطلب دون فتح نافذة أخرى.';
      if(['poll','cancel','request'].includes(action)&&++transientFailures<=2){
        if(!['waiting','revealed','reset_pending_admin','busy_lock'].includes(state)){
          render('error',{message:failure});button.disabled=true;
        }
        schedule(state==='reset_pending_admin'?20000:3000);return;
      }
      render('error',{message:failure});
    }finally{
      clearTimeout(timeout);
      if(id===generation){
        busy=false;controller=null;refresh.setAttribute('aria-busy','false');
        if(action==='submit')updateProof();
        if(pending.signal.aborted&&!timedOut&&!document.hidden)schedule(50);
      }
    }
  }
  form.reset();suggestion.hidden=true;approvalCheck.checked=false;
  render(gate()?'ready_primary':'locked',{loading:true,open:true});
  if(gate())poll();
  closeWindow.onclick=()=>{
    if(state!=='waiting'||!windowStart)return;
    cancel();run('cancel',generation);
  };
  refresh.onclick=()=>{if(state==='waiting'&&Date.now()-lastRefresh>=2500)poll()};
  button.onclick=()=>{
    if(busy||button.hidden||button.disabled)return;
    if(state==='error'||state==='login_confirmed_reset_unavailable'){transientFailures=0;poll();return}
    if(state==='login_confirmed_reset_available'){render('reset_form');return}
    cancel();
    button.hidden=true;get('warning').hidden=true;setLines();
    sync.hidden=false;sync.setAttribute('data-opening','');
    get('sync-text').textContent='جارٍ فتح نافذة الاستلام…';
    const requestId=generation;
    run('request',requestId).finally(()=>{if(generation===requestId)sync.removeAttribute('data-opening')});
  };
  get('reset-back').onclick=()=>{if(!busy)render('login_confirmed_reset_available',confirmed)};
  form.onsubmit=event=>{
    event.preventDefault();
    if(busy||!proof||!form.reportValidity())return;
    lastTicket={device_name:name.value,os_version:os.value,whatsapp_phone:form.elements.whatsapp_phone.value};
    run('submit',generation);
  };
  get('copy-code').onclick=event=>rawCode&&copy(rawCode,event.currentTarget);
  document.addEventListener('visibilitychange',resume);
  return ()=>{
    document.removeEventListener('visibilitychange',resume);cancel();clearCode();
    proofVersion++;if(proofUrl)URL.revokeObjectURL(proofUrl);
    if(email)email.disabled=false;
    form.reset();render('locked');
  };
}
