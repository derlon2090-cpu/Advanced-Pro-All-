import {showNoticeSystems} from './crunchyroll-context.js?v=20261231-platform';
import { bindingHeaders } from './device-bind-client.js';
import { isConfirmedLogin } from './otp-status.js';
import { addReportButton } from './proof-client.js?v=20270101-confirmed';

const POLL_MS=5000, MANUAL_MS=10000, WINDOW_MS=120000;

// A status response describes one order and one window. Never carry forward a
// warning from an earlier poll, or attach an unassigned mailbox event to it.
export function waitStatus(reason, elapsed, remaining, browser=false) {
  if (remaining<=0) return {text:'انتهى وقت الانتظار. جارٍ التحقق من حالة الطلب…',help:true};
  if (reason==='RATE_LIMITED') return {text:'توقّف الفحص مؤقتًا لكثرة المحاولات. سنستأنفه تلقائيًا.',help:true};
  if (reason==='CHECK_FAILED') return {text:'تعذّر تحديث حالة الطلب. سنحاول مجددًا تلقائيًا.',help:true};
  if (reason==='MAIL_SYNC_DELAYED') return {text:'تأخر فحص البريد. سنعيد الفحص تلقائيًا دون فتح نافذة أخرى.',help:true};
  if (reason==='MAIL_FRESH_REQUIRED') return {text:'تعذّر ربط الرمز السابق بجهازك. أبقِ البطاقة مفتوحة واطلب رمزًا جديدًا من التطبيق الرسمي.',help:true};
  if (elapsed>=35) return {text:'بانتظار وصول الرمز… تأكّد أنك طلبته من جهازك المعتمد. لا حاجة لتكرار الطلب. يمكنك التواصل مع الدعم برقم الطلب.',help:true};
  if (elapsed>=10) return {text:'بانتظار وصول الرمز… سيظهر هنا تلقائيًا.',help:false};
  const source=browser?'Crunchyroll':'تطبيق Crunchyroll الرسمي على جهازك المعتمد';
  return {text:'بانتظار وصول الرمز… النافذة مفتوحة. اطلب الكود الآن من '+source+'. إذا طلبته بالفعل، انتظر هنا.',help:false};
}

// Anchor to server time, so a skewed phone clock cannot restart the countdown.
export function windowClock(data, now, previous) {
  const server=Date.parse(data.server_now);
  const start=Date.parse(data.window_started_at);
  const end=Date.parse(data.expires_at);
  const same=previous && previous.id===data.window_started_at;
  const elapsed=Number.isFinite(server-start)?Math.max(0,server-start):0;
  const ttl=Number.isFinite(end-server)?end-server:(Number.isFinite(data.seconds)?data.seconds*1000:WINDOW_MS);
  const opened=Math.min(now-elapsed,same?previous.opened:now);
  return {
    id:data.window_started_at,
    opened,
    deadline:Math.min(opened+WINDOW_MS,now+Math.max(0,ttl),same?previous.deadline:Infinity)
  };
}

const platforms={
  android:'Android',linux:'Linux',windows:'Windows',chromeos:'ChromeOS',apple:'جهاز Apple',
  ios:'iOS',iphone:'iPhone',ipad:'iPad',macos:'macOS',apple_tv:'Apple TV',android_tv:'Android TV',
  tv:'تلفزيون ذكي',console:'جهاز ألعاب',playstation:'PlayStation',xbox:'Xbox',other:'نظام آخر'
};
export function showDeviceComparison(box,comparison){
  if(!box)return false;
  const valid=comparison && Object.hasOwn(platforms,comparison.expected) && Object.hasOwn(platforms,comparison.attempted);
  box.hidden=!valid;
  for(const key of ['expected','attempted']){
    box.querySelector('[data-'+key+']').textContent=valid?platforms[comparison[key]]:'';
  }
  return Boolean(valid);
}

export function mountOtp(fields,token,details,copy,freeze,gate=()=>false,deviceCategory=()=>null,onMatch=()=>{},onCorrected=()=>{}) {
  const panel=fields.querySelector('[data-otp-panel]');
  const get=name=>panel.querySelector('[data-'+name+']');
  const button=get('request'), notice=get('notice'), progress=get('progress'), value=get('value');
  let generation=0, tick, timer, busy=false, state='locked';
  const record=get('login-record');
  const badge=get('badge'),footer=get('quota'),sync=get('sync'),refresh=get('refresh');
  const closeWindow=get('cancel-window'),countdown=get('code-countdown');
  let windowStart=null,codeTick,deadline=0,waitClock=null,waitReason,retryAt=0;
  let manualAt=0,checkingNow=false,cadenceStart=0;
  const clock=n=>String(Math.floor(n/60)).padStart(2,'0')+':'+String(n%60).padStart(2,'0');
  const email=fields.querySelector('[data-copy="accountEmail"]');
  const titles={
    locked:'بانتظار فتح الخزنة',ready_primary:'جاهز للاستلام',waiting:'بانتظار الكود',revealed:'تم تأكيد الكود',
    busy_lock:'الحساب مشغول مؤقتاً',expired_retryable:'انتهت مهلة الدقيقتين',window_ended:'انتهت مهلة الاستلام',expired_cooldown:'انتهت المحاولتان',
    login_confirmed:'تأكيد وصول الكود والدخول',receipt:'تم تأكيد الاستلام',confirmation_pending:'سجل الاستلام',confirmation_conflict:'يتطلب مراجعة',
    blocked_browser:'تنبيه أمني',blocked_device_mismatch:'تنبيه أمني',blocked_country:'تنبيه أمني',blocked_forbidden:'تم تجميد الاشتراك'
  };
  let rawCode='',conceal,updatedTimer,controller,lastRefresh=0;
  const systems=get('notice-systems');
  const fix=get('platform-fix'),openFix=get('fix-open'),review=get('fix-review'),check=get('fix-check');
  const apply=get('fix-apply'),dismiss=get('fix-cancel'),feedback=get('fix-feedback');
  const showFix=eligibility=>{
    if(!fix)return;
    fix.hidden=!['available','check_android'].includes(eligibility);
    review.hidden=true;check.checked=false;apply.disabled=true;dismiss.disabled=false;check.disabled=false;
    feedback.textContent='';openFix.hidden=eligibility!=='available';
    openFix.setAttribute('aria-expanded','false');
    get('fix-info').textContent=eligibility==='available'
      ? 'يمكنك تصحيح النظام مرة واحدة قبل استلام أول كود. سيبقى الطلب مرتبطًا بهذا الجهاز.'
      : 'أوقف وضع سطح المكتب في هذا المتصفح على جهاز Android، ثم حدّث الصفحة وافتح الخزنة مجددًا.';
  };
  const clearCode=()=>{
    clearInterval(codeTick);deadline=0;countdown.textContent='';clearTimeout(conceal);clearTimeout(updatedTimer);rawCode=value.textContent=get('metadata').textContent='';
    get('result').hidden=get('updated').hidden=true;
  };
  const cancel=()=>{
    generation++;clearTimeout(timer);clearInterval(tick);tick=null;controller?.abort();controller=null;busy=false;
    refresh.setAttribute('aria-busy','false');
  };
  const setLines=(title='',detail='',note='',bottom='')=>{
    notice.textContent=title;get('detail').textContent=detail;get('note').textContent=note;footer.textContent=bottom;
  };
  const drawWaiting=()=>{
    if(state!=='waiting'||!waitClock)return;
    const now=Date.now();
    const left=Math.max(0,Math.ceil((waitClock.deadline-now)/1000));
    const elapsed=Math.floor((now-waitClock.opened)/1000);
    const status=waitStatus(waitReason,elapsed,left,details.allow_browser_login);
    const message=get('sync-text');
    const text=checkingNow?'جاري الفحص الفوري…':status.text;
    if(message.textContent!==text)message.textContent=text;
    get('support').hidden=!status.help;
    const retry=Math.ceil((Math.max(manualAt,waitReason==='RATE_LIMITED'?retryAt:0)-now)/1000);
    refresh.disabled=!left||busy||retry>0;
    refresh.textContent=retry>0?'تحقق الآن ('+retry+' ث)':'تحقق الآن';
    progress.value=Math.min(progress.max,left);
    badge.textContent='بانتظار الكود • '+clock(left);
    if(!left){
      cancel();
      render('window_ended');
    }
  };
  function render(next,data={}){
    if(next==='confirmation_pending'||(next==='login_confirmed'&&data.status==='code_confirmed_and_logged')||
       (next==='revealed'&&!data.otp_code&&data.otp_delivered_at&&Date.parse(data.otp_expires_at)<=Date.parse(data.server_now)))next='receipt';
    const changed=next!==panel.dataset.state;
    state=panel.dataset.state=next;
    const displayNotice=state==='confirmation_conflict'||state.startsWith('login_confirmed');
    showNoticeSystems(systems,globalThis.navigator,displayNotice?data:null);
    const comparison=state==='blocked_device_mismatch'?data.device_comparison:null;
    const compared=showDeviceComparison(get('device-comparison'),comparison);
    showFix(data.android_correction);
    const inner=panel.querySelector('.otp-inner');
    if(changed && state==='ready_primary' && record.childNodes.length)record.replaceChildren();
    if(changed){
      inner.classList.remove('changed');void inner.offsetWidth;inner.classList.add('changed');
      badge.textContent=titles[state]||'استلام كود الدخول';
    }
    const locked=state==='locked',waiting=state==='waiting';
    closeWindow.hidden=!waiting||!data.window_started_at;
    windowStart=waiting?data.window_started_at:null;
    if(!waiting){clearInterval(tick);tick=null;waitClock=null;waitReason=undefined;retryAt=0;refresh.disabled=false}
    if(state!=='revealed')clearCode();
    if(email)email.disabled=state==='busy_lock';
    get('checklist').hidden=get('hint').hidden=!locked;
    get('warning').hidden=state!=='ready_primary'||details.allow_browser_login;
    record.hidden=state!=='receipt'&&state!=='login_confirmed'&&!data.report_available;
    if(data.report_available&&state!=='login_confirmed'&&!record.querySelector('[data-download-proof]'))addReportButton(record,token);
    progress.hidden=sync.hidden=refresh.hidden=!waiting;
    if(!waiting)get('support').hidden=!['expired_cooldown','quota'].includes(state);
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
      case 'checking': setLines('جارٍ استعادة حالة الجلسة…');break;
      case 'ready_primary':
        setLines('جاهز لاستلام الكود المباشر','افتح نافذة الاستلام ثم اطلب الكود من التطبيق. إذا طلبته للتو، سنراجع آخر 20 ثانية ونتحقق من ارتباطه بطلبك.','','تبدأ مهلة الدقيقتين عند الضغط على الزر');
        action('استلام كود الدخول المباشر',!!data.loading);break;
      case 'waiting': {
        const same=waitClock && waitClock.id===data.window_started_at;
        if(!same){
          cadenceStart=Date.now();
          lastRefresh=checkingNow?-Infinity:cadenceStart;
          manualAt=cadenceStart+MANUAL_MS;
        }
        waitClock=windowClock(data,Date.now(),waitClock);
        waitReason=data.code;
        progress.max=WINDOW_MS/1000;
        if(!same || !tick) {
          clearInterval(tick);
          tick=setInterval(drawWaiting,1000);
        }
        drawWaiting();
        break;
      }
      case 'window_ended':
        setLines('انتهت مهلة الدقيقتين','تحقّق من حالة الطلب قبل فتح نافذة جديدة.');
        action('تحديث حالة الطلب');
        break;
      case 'confirmation_conflict':
        setLines('تعارض في سجل الدخول','تواصل مع الدعم لمراجعة الجلسة.');
        get('support').hidden=false;
        break;
      case 'confirmation_timeout':
        badge.textContent='انتهت صلاحية الكود';
        setLines('انتهت مدة العرض','راجع سجل الاستلام أو تواصل مع الدعم إذا واجهت مشكلة.');
        get('support').hidden=false;
        break;
      case 'revealed': {

        if(!data.otp_code){clearCode();setLines('انتهت مدة عرض الكود.','يمكنك مراجعة سجل الاستلام.');break}
        if(rawCode&&rawCode!==data.otp_code||data.code_updated&&!rawCode){
          get('updated').hidden=false;clearTimeout(updatedTimer);updatedTimer=setTimeout(()=>get('updated').hidden=true,3500);
        }
        rawCode=data.otp_code;
        value.textContent=rawCode.slice(0,3)+' '+rawCode.slice(3);
        get('result').hidden=false;
        const remaining=Date.parse(data.otp_expires_at||data.reveal_expires_at)-Date.parse(data.server_now);
        const end=Date.now()+(Number.isFinite(remaining)?Math.max(0,remaining):180000);
        deadline=deadline?Math.min(deadline,end):end;
        const drawCode=()=>{
          const seconds=Math.max(0,Math.ceil((deadline-Date.now())/1000));
          countdown.textContent='ينتهي خلال '+clock(seconds);
          if(!seconds)render('receipt',{otp_delivered_at:data.otp_delivered_at});
        };
        get('metadata').textContent='متاح للنسخ حتى انتهاء الصلاحية';
        footer.textContent='يُخفى الكود تلقائيًا عند انتهاء صلاحيته.';
        clearInterval(codeTick);codeTick=setInterval(drawCode,1000);drawCode();
        break;
      }
      case 'expired_retryable':
        setLines('انتهت المهلة دون عرض كود مطابق','افتح النافذة أولًا، ثم اطلب كودًا جديدًا من التطبيق.','','تبقّت نافذة واحدة اليوم');
        action('إعادة فتح نافذة لمدة دقيقتين');break;
      case 'expired_cooldown':
        setLines('انتهت المحاولتان دون عرض كود مطابق','تواصل مع الدعم برقم الطلب للتحقق من جهاز المشاهدة وحالة البريد.','','انتهت محاولتا اليوم');break;
      case 'receipt':
      case 'login_confirmed': {
        const receipt=state==='receipt';
        const time=Date.parse(receipt?data.otp_delivered_at:data.confirmed_at);
        const stamp=Number.isFinite(time)?new Date(time).toLocaleString('ar-SA-u-ca-gregory-nu-latn',{timeZone:'Asia/Riyadh',dateStyle:'medium',timeStyle:'medium'})+' بتوقيت الرياض':'';
        setLines(receipt?'تم استلام الكود وتسجيل وقت الاستلام':'تم تأكيد وصول الكود والدخول',
          receipt?'اكتملت الخطوة الثالثة وانتهت صلاحية الكود.':'','',(stamp?(receipt?'وقت الاستلام · ':'وقت التأكيد · ')+stamp:''));
        if(!record.querySelector('strong')){
          const heading=document.createElement('strong'),summary=document.createElement('span');
          heading.textContent=receipt?'سجل استلام الكود والمقعد':'سجل الدخول والمقعد';
          const seat=String(details.profile_name||'').trim();
          summary.textContent=[details.order_number && 'الطلب #'+details.order_number,
            /^[1-4]$/.test(seat) && 'المقعد '+seat].filter(Boolean).join(' · ');
          record.replaceChildren(heading,summary);
          addReportButton(record,token);
        }
        break;
      }
      case 'busy_lock': {
        action('بانتظار توفر الحساب',true);
        clearInterval(tick);
        const end=Date.now()+(data.retry_after_seconds||3)*1000;
        const draw=()=>setLines('يوجد مستخدم آخر على نفس الحساب يستلم كود الدخول حالياً','متبقي '+clock(Math.max(0,Math.ceil((end-Date.now())/1000))),'سيُفعّل الزر تلقائياً فور انتهاء الاستلام. لم تُخصم أي محاولة.');
        draw();tick=setInterval(()=>{
          draw();
          if(Date.now()>=end){clearInterval(tick);action('تحديث حالة الطلب')}
        },1000);break;
      }
      case 'blocked_device_mismatch':
      case 'blocked_country': {
        const country=state==='blocked_country';
        const corrected=compared&&comparison.corrected;
        const samePlatform=compared&&comparison.expected===comparison.attempted;
        const desktop=compared&&comparison.expected==='linux'&&comparison.attempted==='android';
        if(country)setLines('تعذّرت مطابقة دولة الدخول',data.message||'حُجب الكود لحماية حسابك.','إذا لم تكن هذه محاولتك، تواصل مع الدعم.');
        else if(corrected)setLines('صُحّح نظام المشاهدة إلى Android','حُجب الكود السابق لاختلاف الجهاز وقت المحاولة.','افتح نافذة جديدة ثم اطلب كودًا من تطبيق Android.');
        else setLines(samePlatform?'تعذّرت مطابقة الجهاز':'حُجب الكود لاختلاف الجهاز',
          samePlatform?'تطابق اسم النظام وحده لا يكفي لتأكيد الجهاز.':compared?'لم يطابق إشعار الدخول جهاز المشاهدة وقت المحاولة.':'تعذّر تحديد نظام الجهاز الوارد في الإشعار.',
          desktop?'قد يظهر جوال Android باسم Linux في وضع سطح المكتب. راجع نظام التطبيق قبل المحاولة مجددًا.':'استخدم التطبيق على جهازك المعتمد. إذا لم تكن هذه محاولتك، تواصل مع الدعم.');
        get('support').hidden=false;
        action(country?'إعادة المحاولة من الدولة المسجّلة':corrected?'فتح نافذة جديدة':'إعادة المحاولة على جهازي المعتمد');
        break;
      }
      case 'blocked_browser':
        setLines('تنبيه دخول من متصفح',data.message||'استخدم تطبيق Crunchyroll الرسمي للدخول.','إذا لم تكن هذه محاولتك، تواصل مع الدعم.');
        get('support').hidden=false;
        action('إعادة المحاولة عبر التطبيق');break;
      case 'blocked_forbidden':
        setLines(data.message||'الوصول إلى الخزنة موقوف للمراجعة.');get('support').hidden=false;break;
      default:
        setLines(data.message||'تعذّر استلام الكود. أعد فتح الخزنة.');
        if(['blocked','error'].includes(state))action('إعادة المحاولة');
    }
  }
  const poll=(manual=false)=>{
    if(busy||document.hidden)return;
    const now=Date.now();
    if(waitClock&&now>=waitClock.deadline){drawWaiting();return}
    if(now<retryAt&&(!manual||waitReason==='RATE_LIMITED')){if(waitClock)schedule(retryAt-now);return}
    if(!manual&&waitClock&&now-lastRefresh<POLL_MS){schedule(POLL_MS-(now-lastRefresh));return}
    clearTimeout(timer);run('poll',generation);
  };
  function schedule(ms){
    clearTimeout(timer);
    if(state!=='waiting'||!waitClock)return;
    retryAt=Date.now()+ms;
    if(!document.hidden&&retryAt<waitClock.deadline)timer=setTimeout(poll,ms);
  }
  // Keep a five-second cadence without overlapping or replaying missed ticks.
  function scheduleNext(){
    const elapsed=Math.max(0,Date.now()-cadenceStart);
    schedule(POLL_MS-elapsed%POLL_MS);
  }
  const resume=()=>{
    if(document.hidden){clearTimeout(timer);controller?.abort()}
    else if(state==='revealed'&&deadline&&Date.now()>=deadline)render('receipt');
    else if(state==='waiting'||state==='checking')poll();
  };
  async function run(action,id){
    if(id!==generation||busy)return;
    if(!gate()&&!(['poll','cancel','request'].includes(action)&&['waiting','revealed','confirmation_pending','window_ended','expired_retryable','busy_lock'].includes(state))){
      cancel();render('locked',{message:'أعد فتح الخزنة لاستكمال الطلب.'});return;
    }
    busy=true;
    const pending=new AbortController();
    controller=action==='poll'?pending:null;
    let timedOut=false,firstPoll=false;
    const timeout=setTimeout(()=>{timedOut=true;pending.abort()},action==='poll'?20000:15000);
    let failure='تعذّر الوصول للخدمة. تحقّق من الاتصال ثم أعد التحقق من حالة الطلب.';
    if(action==='poll'&&state==='waiting'){
      if(!checkingNow||!Number.isFinite(lastRefresh))lastRefresh=Date.now();
      refresh.disabled=true;refresh.setAttribute('aria-busy','true');drawWaiting();
    }
    try{
      const headers=await bindingHeaders(token,{'content-type':'application/json'});
      if(id!==generation)return;
      if(action==='poll'){
        if(document.hidden||pending.signal.aborted)return;
        if(waitClock&&Date.now()>=waitClock.deadline){drawWaiting();return}
      }
      // Initial restoration and manual receipt checks must never trigger a mailbox scan.
      const route=action==='poll'&&!waitClock?'restore-otp':action+'-otp';
      const payload=action==='cancel'?{window_started_at:windowStart}:{device_category:deviceCategory()};
      if(id!==generation)return;
      const response=await fetch('/api/public/track?_route='+route+'&token='+encodeURIComponent(token),
        {method:'POST',headers,body:JSON.stringify(payload),cache:'no-store',signal:pending.signal});
      const data=await response.json().catch(()=>({}));
      if(id!==generation)return;

      if(response.status===429&&!data.status){
        const seconds=Math.max(5,Number(response.headers.get('Retry-After'))||60);
        if(['revealed','confirmation_pending','window_ended'].includes(state)){
          retryAt=Date.now()+seconds*1000;
          notice.textContent='انتظر '+seconds+' ثانية قبل التحديث.';return;
        }
        if(!['waiting','revealed','confirmation_pending'].includes(state)){
          render('error',{message:'طلبات متقاربة. حاول مجددًا بعد '+seconds+' ثانية.'});
          retryAt=Date.now()+seconds*1000;
          return;
        }
        if(state==='waiting'){
          retryAt=Date.now()+seconds*1000;
          waitReason='RATE_LIMITED';drawWaiting();
        }
        if(id===generation)schedule(seconds*1000);return;
      }
      if(!data.status||data.status==='unavailable'){
        failure=response.status===403||response.status===401?'تعذّر التحقق من الجلسة. أعد فتح الخزنة من جهازك الموثّق.':
          'تعذّر تحميل حالة الطلب من الخادم. أعد التحقق دون طلب كود جديد.';
        throw Error('unavailable');
      }
      retryAt=0;
      const confirmedLogin=response.ok && isConfirmedLogin(data.status);
      let next=confirmedLogin?'login_confirmed':data.otp_code?'revealed':data.status;
      if(!confirmedLogin && String(data.status).startsWith('login_confirmed'))next='error';
      if(next==='device_mismatch_otp')next='blocked_device_mismatch';
      if(next==='consent_required'||data.code==='VAULT_OR_DEVICE_NOT_VERIFIED')next='locked';
      if(next==='frozen')next='blocked_forbidden';
      if(next==='expired_retryable'&&data.empty_window_retries>=2)next='expired_cooldown';
      if(state!==next || (rawCode && data.otp_code && rawCode!==data.otp_code)){
        const matched=next==='login_confirmed';
        if(matched&&data.status!=='code_confirmed_and_logged') onMatch();
        if(data.otp_code || matched || ['blocked','blocked_browser','blocked_country','blocked_device_mismatch'].includes(next))
          window.dispatchEvent(new Event('session-log-refresh'));
      }
      firstPoll=action==='request'&&next==='waiting';
      checkingNow=firstPoll;
      render(next,data);
      if(id!==generation)return;
      if(next==='waiting'&&!firstPoll)scheduleNext();
    }catch{
      if(id!==generation||(pending.signal.aborted&&!timedOut))return;
      if(['revealed','confirmation_pending','window_ended'].includes(state)){
        notice.textContent='تعذّر التحديث. حاول مجددًا.';return;
      }
      if(timedOut)failure='تأخر رد الخادم. تحقّق من حالة الطلب دون فتح نافذة أخرى.';
      if(state==='waiting'){
        waitReason='CHECK_FAILED';drawWaiting();
        if(id===generation)scheduleNext();
        return;
      }
      render('error',{message:failure});
    }finally{
      clearTimeout(timeout);
      if(id===generation){
        busy=false;controller=null;refresh.setAttribute('aria-busy','false');
        if(firstPoll&&state==='waiting')poll();
        else{
          checkingNow=false;
          if(state==='waiting')drawWaiting();
        }
        if(pending.signal.aborted&&!timedOut&&!document.hidden)resume();
      }
    }
  }
  if(gate()&&details.viewReady===true)render('ready_primary');
  else {
    render(gate()?'checking':'locked',{loading:true,open:true});
    if(gate())poll();
  }
  if(fix){
    openFix.onclick=()=>{
      if(busy||fix.hidden||openFix.hidden)return;
      openFix.hidden=true;openFix.setAttribute('aria-expanded','true');review.hidden=false;
      button.disabled=true;check.focus();
    };
    check.onchange=()=>{apply.disabled=busy||!check.checked};
    dismiss.onclick=()=>{
      if(busy)return;
      showFix('available');button.disabled=false;openFix.focus();
    };
    apply.onclick=async()=>{
      if(busy||fix.hidden||review.hidden||!check.checked||apply.disabled)return;
      if(!gate()){render('locked',{message:'أعد فتح الخزنة لتأكيد التصحيح.'});return}
      const id=generation;
      busy=true;apply.disabled=dismiss.disabled=check.disabled=true;
      feedback.textContent='جارٍ التحقق من الجهاز وحالة الطلب…';
      try{
        const headers=await bindingHeaders(token,{'content-type':'application/json'});
        if(id!==generation)return;
        const response=await fetch('/api/public/track?_route=correct-platform-otp&token='+encodeURIComponent(token),{
          method:'POST',headers,body:JSON.stringify({confirm_android:true}),cache:'no-store',signal:AbortSignal.timeout(10000)
        });
        const result=await response.json();
        if(id!==generation)return;
        if(!response.ok||result.status!=='corrected'){
          if(result.status==='check_android'){showFix('check_android');button.disabled=false;return}
          throw Error('correction_unavailable');
        }
        const prior=state;
        onCorrected();
        render(prior==='expired_cooldown'||prior==='expired_retryable'?prior:'ready_primary');
        notice.textContent='تم تصحيح نظام المشاهدة إلى Android';
        if(prior!=='expired_cooldown')get('detail').textContent='افتح نافذة جديدة ثم اطلب الكود من التطبيق على هذا الجهاز.';
      }catch{
        if(id===generation)render('error',{message:'تعذّر تأكيد التصحيح. حدّث الصفحة وافتح الخزنة للتحقق من النظام المسجّل.'});
      }finally{if(id===generation)busy=false}
    };
  }
  closeWindow.onclick=()=>{
    if(state!=='waiting'||!windowStart)return;
    cancel();run('cancel',generation);
  };
  refresh.onclick=()=>{
    if(state!=='waiting'||document.hidden||busy||refresh.disabled||Date.now()<manualAt)return;
    if(waitReason==='RATE_LIMITED'&&Date.now()<retryAt)return;
    manualAt=Date.now()+MANUAL_MS;checkingNow=true;
    poll(true);
  };
  button.onclick=()=>{
    if(busy||button.hidden||button.disabled)return;
    if(['revealed','confirmation_pending','window_ended','busy_lock'].includes(state)){
      if(Date.now()>=retryAt)poll();
      return;
    }
    if(state==='error'){poll();return}
    cancel();
    showFix();
    showDeviceComparison(get('device-comparison'),null);
    button.disabled=true;button.hidden=true;get('warning').hidden=true;setLines();
    sync.hidden=false;sync.setAttribute('data-opening','');
    get('sync-text').textContent='جاري الفحص الفوري…';
    const requestId=generation;
    run('request',requestId).finally(()=>{if(generation===requestId)sync.removeAttribute('data-opening')});
  };
  get('copy-code').onclick=event=>{
    if(!rawCode||!deadline)return;
    if(Date.now()>=deadline){render('receipt');return}
    return copy(rawCode,event.currentTarget);
  };
  document.addEventListener('visibilitychange',resume);
  return ()=>{
    document.removeEventListener('visibilitychange',resume);cancel();clearCode();
    if(email)email.disabled=false;
    record.replaceChildren();render('locked');
  };
}
