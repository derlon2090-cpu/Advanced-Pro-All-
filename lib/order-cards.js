import { reviewTags } from './review-tags.js';
import { bindingHeaders } from './device-bind-client.js';

const paths={
  receipt:'M5 21V3l2 1.5L9.5 3 12 4.5 14.5 3 17 4.5 19 3v18l-2-1.5-2.5 1.5-2.5-1.5-2.5 1.5L7 19.5Z M8.5 9h7 M8.5 13h5',
  shield:'M12 2 3.5 5v6c0 5.5 4 9 8.5 11 4.5-2 8.5-5.5 8.5-11V5Z M8.5 11.5 11 14l5-5',
  device:'M11 17H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h15a2 2 0 0 1 2 2v5 M9 17v4 M6 21h6 M22 16.5a4.5 4.5 0 1 1-9 0 4.5 4.5 0 1 1 9 0 M15.6 16.5l1.3 1.3 2.6-2.7',
  bell:'M18 9a6 6 0 0 0-12 0c0 5-2 6-2 8h16c0-2-2-3-2-8 M10 20a2.4 2.4 0 0 0 4 0 M12 2v1',
  history:'M3 5v5h5 M3.4 10a9 9 0 1 1 .8 6 M12 7v5l3.5 2',
  lock:'M5 10h14v11H5Z M8 10V7a4 4 0 1 1 8 0v3 M12 14v3',
  renew:'M3 5v5h5 M3.4 10a9 9 0 0 1 17-1 M21 19v-5h-5 M20.6 14a9 9 0 0 1-17 1',
  star:'M12 2 15 8.5 22 9.4 16.8 14.5 18.2 21.7 12 18.2 5.8 21.7 7.2 14.5 2 9.4 9 8.5Z',
  users:'M16 21v-2a5 5 0 0 0-5-5H7a5 5 0 0 0-5 5v2 M13 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0 M17 3.3a4 4 0 0 1 0 7.4 M18 14a5 5 0 0 1 4 5v2',
  gift:'M3 8h18v4H3z M5 12v9h14v-9 M12 8v13 M12 8C1 8 5-3 12 8 19-3 23 8 12 8'
};
const icon=name=>'<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" fill="none"><path d="'+paths[name]+'"/></svg>';
const heading=(name,title)=>'<div class="ec-heading"><span>'+icon(name)+'</span><h2>'+title+'</h2><b></b></div>';
const labels=['','دون المتوقع','تحتاج إلى تحسين','جيد','جيد جدًا','تجربة ممتازة'];

const titles={
  '.package-card':'receipt','.status-head':'shield','.trusted-device-head':'device',
  '.reminder-card':'bell','.review-card':'star','.session-log-heading':'history',
  '.summary-session-card':'history','.account-card':'lock','.renewal-card':'renew','.upsell-card':'gift'
};
function decorateTitles(){
  const stack=document.querySelector('.order-details .track-stack');
  if(!stack) return;
  for(const [selector,name] of Object.entries(titles)){
    const title=stack.querySelector(selector+' h2');
    if(!title || title.querySelector('.detail-icon')) continue;
    title.classList.add('detail-title');
    title.insertAdjacentHTML('afterbegin','<span class="detail-icon" aria-hidden="true">'+icon(name)+'</span>');
  }
}

export function mountCards({token,review,verified,actions,supportHref,copyToClipboard}) {
  decorateTitles();
  const transfer=document.querySelector('#transferLink');
  if(verified && transfer) transfer.onclick=async()=>{
    const result=document.querySelector('#transferResult');
    transfer.disabled=true;
    result.hidden=false;
    result.textContent='جارٍ إنشاء الرابط…';
    try{
      const {ticket}=await post('transfer-link',{action:'transfer_link'});
      if(!ticket) throw Error('تعذّر إنشاء الرابط.');
      const url='https://advpro.app/order-device-transfer#'+ticket;
      result.innerHTML='<p>افتحه على جهازك الجديد خلال 10 دقائق. سيُطلب تأكيد آخر 4 أرقام من جوالك. لا تشاركه مع أحد.</p><input readonly dir="ltr" aria-label="رابط نقل الجهاز"><button type="button">نسخ الرابط</button>';
      const input=result.querySelector('input'),copy=result.querySelector('button');
      input.value=url;
      copy.onclick=async()=>{
        try{await copyToClipboard(url);copy.textContent='تم النسخ ✓';}
        catch{input.select();copy.textContent='انسخ الرابط يدويًا';}
      };
      setTimeout(()=>{
        if(!result.isConnected) return;
        result.textContent='انتهت صلاحية الرابط.';
        transfer.disabled=false;
      },600000);
    }catch{
      result.textContent='تعذّر إنشاء رابط النقل. تأكد من توفر فرصة النقل وحاول مرة أخرى.';
      transfer.disabled=false;
    }
  };
  const invite=document.querySelector('#verifiedInvite');
  const data=verified ? actions.referralProgram : null;
  if(invite && !data?.enabled){
    const state=!verified ? 'verify' : actions.referralState || 'unavailable';
    const [badge,message]=({
      verify:['بانتظار التوثيق','وثّق جهازك لعرض رابط الدعوة إذا كان طلبك مؤهلًا.'],
      retry:['تعذّر التحميل','تعذّر تحميل دعواتك الآن. أعد المحاولة لعرض تقدّمك.'],
      disabled:['متوقف مؤقتًا','برنامج الدعوات متوقف مؤقتًا.'],
      unavailable:['غير متاح','يتوفر رابط الدعوة للطلبات المدفوعة المرتبطة برقم جوال ومعرّف طلب من سلة.']
    })[state];
    invite.innerHTML=heading('users','دعوة الأصدقاء')+'<p></p>';
    invite.querySelector('b').textContent=badge;
    invite.querySelector('p').textContent=message;
    if(state==='retry'){
      const retry=document.createElement('button');
      retry.type='button';
      retry.textContent='إعادة المحاولة';
      retry.onclick=()=>location.reload();
      invite.append(retry);
    }
  }
  const root=document.querySelector('#verifiedReview');
  if(!root) return;
  const post=async (route,body)=>{
    const response=await fetch('/api/public/track?_route='+route+'&token='+encodeURIComponent(token),{
      method:'POST',headers:await bindingHeaders(token,{'content-type':'application/json'}),body:JSON.stringify(body)
    });
    const data=await response.json();
    if(!response.ok) throw Error(data.message || 'تعذر الحفظ، حاول مجددًا.');
    return data;
  };
  const help=el=>{
    el.href=supportHref;
    el.target='_blank';
    el.rel='noopener noreferrer';
  };
  const draw=state=>{
    const done=state.submitted, live=!done && state.eligible;
    root.innerHTML=heading('star','تقييم تجربتك')+'<div class="ec-stars"></div><div class="ec-message" aria-live="polite"></div>';
    const badge=root.querySelector('b'), stars=root.querySelector('.ec-stars'), info=root.querySelector('.ec-message');
    let rating=state.rating || 0;
    function paint(value){
      Array.from(stars.children).forEach((star,i)=>{
        star.classList.toggle('filled',i<value);
        if(live) star.setAttribute('aria-pressed',String(i+1===rating));
      });
      if(live) info.textContent=labels[value] || 'اختر عدد النجوم لتقييم تجربتك';
    }
    for(let i=1;i<=5;i++){
      const button=document.createElement('button');
      button.type='button';
      button.setAttribute('aria-label',i+' من 5');
      button.dataset.rating=i;
      button.disabled=!live;
      button.innerHTML=icon('star');
      stars.append(button);
    }
    paint(rating);
    if(done){
      badge.textContent='تم التقييم ✓';
      info.textContent=state.comment || labels[rating] || 'شكرًا لك';
      root.insertAdjacentHTML('beforeend','<small id="reviewResult">تم توثيق تقييمك ✓</small>');
      return;
    }
    if(!live){
      stars.classList.add('ec-locked');
      paint(5);
      info.textContent='يتاح التقييم بعد 24 ساعة من أول فتح ناجح للخزنة.';
      badge.textContent='بعد فتح الخزنة';
      window.addEventListener('session-log-refresh',()=>{if(badge.isConnected && !state.remainingMs) draw({remainingMs:86400000});},{once:true});
      if(state.remainingMs>0){
        const end=Date.now()+state.remainingMs;
        const tick=()=>{
          if(!root.isConnected || !badge.isConnected) return;
          const left=end-Date.now();
          if(left<=0) return draw({eligible:true});
          badge.textContent='متاح بعد '+(left>=3600000 ? Math.ceil(left/3600000)+' ساعة' : left>60000 ? Math.ceil(left/60000)+' دقيقة' : Math.ceil(left/1000)+' ثانية');
          setTimeout(tick,Math.min(left,left>60000?15000:1000));
        };
        tick();
      }
      return;
    }
    badge.className='ec-ready';
    badge.textContent='متاح الآن';
    root.insertAdjacentHTML('beforeend','<form id="reviewExtra" hidden><p hidden>نأسف لأي إزعاج! هل تواجه مشكلة حاليًا؟ <a>تواصل مع الدعم الفني</a></p><div class="ec-tags"></div><textarea id="reviewComment" maxlength="240" rows="2" aria-label="تعليق اختياري" placeholder="شاركنا رأيك (اختياري)"></textarea><small>240 حرفًا متبقيًا</small><button class="ec-primary review-submit" type="submit">إرسال التقييم</button><output role="status"></output></form>');
    const extra=root.querySelector('form'), tags=extra.querySelector('.ec-tags'), comment=extra.querySelector('textarea');
    help(extra.querySelector('a'));
    comment.oninput=()=>extra.querySelector('small').textContent=(240-comment.value.length)+' حرفًا متبقيًا';
    for(const button of stars.children){
      const n=Number(button.dataset.rating);
      button.onmouseenter=()=>paint(n);
      button.onmouseleave=()=>paint(rating);
      button.onclick=()=>{
        if(!rating || (rating>=4)!==(n>=4)){
          tags.replaceChildren();
          for(const label of reviewTags(n)){
            const chip=document.createElement('button');
            chip.type='button';chip.textContent=label;chip.setAttribute('aria-pressed','false');
            chip.onclick=()=>chip.setAttribute('aria-pressed',String(chip.getAttribute('aria-pressed')!=='true'));
            tags.append(chip);
          }
        }
        rating=n;paint(n);extra.hidden=false;
        extra.querySelector('p').hidden=n>2;
      };
    }
    extra.onsubmit=async event=>{
      event.preventDefault();
      const submit=extra.querySelector('[type=submit]');
      if(!rating || submit.disabled)return;
      submit.disabled=true;
      try {
        draw(await post('review',{rating,comment:comment.value,tags:Array.from(tags.querySelectorAll('[aria-pressed=true]'),el=>el.textContent)}));
      } catch(error){extra.querySelector('output').textContent=error.message;submit.disabled=false;}
    };
  };
  draw(review);

  if(!invite) return;
  if(data?.enabled){
    invite.innerHTML=heading('users','ادعُ 5 أصدقاء واحصل على كود خصم خاص')+
      '<div class="ec-path"></div><progress class="referral-progress" max="5"></progress><small>يُحتسب الصديق تلقائيًا عند إتمام أول طلب مدفوع كعميل جديد واستلامه عبر البوابة.</small>';
    invite.querySelector('b').textContent=data.count+'/5 مكتمل';
    invite.querySelector('progress').value=data.count;
    const path=invite.querySelector('.ec-path');
    for(let i=1;i<=5;i++){
      const point=document.createElement('span'), done=i<=data.count, pending=i<=data.count+(data.pending||0);
      point.className=done?'complete':pending?'pending':'';
      point.title=done?'مكتمل':pending?'بانتظار إتمام الطلب وفتح الخزنة':'بانتظار صديق';
      point.textContent=done?'✓':i;
      path.append(point);
    }
    path.insertAdjacentHTML('beforeend','<strong>'+icon('gift')+' كود الخصم</strong>');
    if(data.pending) path.insertAdjacentHTML('afterend','<small>الحد المتقطّع يعني أن الطلب بانتظار الإتمام وفتح الخزنة.</small>');
    const copy=(button,value)=>{
      const original=button.textContent;
      button.onclick=async()=>{
        try {await copyToClipboard(value);button.textContent='تم النسخ ✓';}
        catch {button.textContent='انسخ النص يدويًا';}
        setTimeout(()=>button.textContent=original,2000);
      };
    };
    if(data.coupon || ['eligible','pending_fulfillment','claiming'].includes(data.rewardStatus)){
      const panel=document.createElement('div');
      panel.className='ec-reward';
      invite.append(panel);
      const showReward=result=>{
        panel.replaceChildren();
        if(result.rewardStatus==='used'){
          panel.innerHTML='<strong class="ec-used">تم استخدام الكود ✓</strong>';
          return;
        }
        if(!result.coupon){
          panel.innerHTML='<button type="button" class="ec-primary ec-claim">المطالبة بكود الخصم (10%)</button><small>تبدأ صلاحية الكود (3 أيام) فور الضغط على المطالبة • للاستخدام مرة واحدة</small><output role="status"></output><a hidden>تواصل مع الدعم</a>';
          const button=panel.querySelector('button'),note=panel.querySelector('output'),support=panel.querySelector('a');
          help(support);
          button.onclick=async()=>{
            if(button.disabled)return;
            button.disabled=true;
            button.textContent='جارٍ إصدار كودك الخاص...';
            note.textContent='';support.hidden=true;
            try {
              const reward=await post('invite-claim',{action:'claim_reward'});
              if(!reward.coupon)throw Error();
              showReward(reward);
            } catch {
              note.textContent='تعذّر إصدار الكود الآن. استحقاقك محفوظ، أعد المحاولة أو تواصل مع الدعم.';
              button.textContent='إعادة المطالبة بكود الخصم (10%)';
              button.disabled=false;support.hidden=false;
            }
          };
          return;
        }
        panel.innerHTML='<div class="coupon-unlocked ec-ticket"><bdi dir="ltr" class="tabular-nums font-bold tracking-wider"></bdi><button class="ec-primary" type="button">نسخ الكود</button></div><strong class="ec-time"></strong><a class="ec-primary" rel="noopener noreferrer" target="_blank">الانتقال للمتجر لاستخدام الكود ←</a><output role="status"></output>';
        const button=panel.querySelector('button'),shop=panel.querySelector('a'),timer=panel.querySelector('.ec-time'),note=panel.querySelector('output');
        panel.querySelector('bdi').textContent=result.coupon;
        copy(button,result.coupon);
        shop.href=data.storeUrl || 'https://advanced-pro.com/';
        shop.onclick=async event=>{
          event.preventDefault();
          const copying=copyToClipboard(result.coupon);
          const tab=window.open('about:blank','_blank');
          if(tab)tab.opener=null;
          try {await copying;note.textContent='تم نسخ الكود — الصقه في السلة';}
          catch {note.textContent='تعذّر النسخ التلقائي. انسخ الكود يدويًا.';}
          setTimeout(()=>{note.textContent='';},3000);
          if(tab)tab.location.replace(shop.href);
          else location.assign(shop.href);
        };
        const expires=Date.parse(result.coupon_expires_at);
        const offset=(Date.parse(result.serverNow)||Date.now())-Date.now();
        const tick=()=>{
          if(!timer.isConnected)return;
          const left=Math.ceil((expires-Date.now()-offset)/1000);
          if(left<=0){
            timer.textContent='انتهت صلاحية الكود';
            button.hidden=true;shop.hidden=true;
            return;
          }
          const digits=n=>String(Math.floor(n)).padStart(2,'0');
          const days=Math.floor(left/86400);
          const prefix=['','يوم و','يومين و','3 أيام و'][days] || '';
          timer.textContent='الوقت المتبقي '+prefix+[digits(left/3600%24),digits(left/60%60),digits(left%60)].join(':');
          setTimeout(tick,1000);
        };
        if(Number.isFinite(expires))tick();
        const refreshUsed=async()=>{
          if(!timer.isConnected || button.hidden){
            document.removeEventListener('visibilitychange',refreshUsed);
            return;
          }
          if(document.hidden)return;
          try{
            const current=await post('invite-claim',{action:'reward_status'});
            if(current.rewardStatus==='used'){
              document.removeEventListener('visibilitychange',refreshUsed);
              showReward(current);
            }
          }catch{ /* Keep the last confirmed state until the next visit. */ }
        };
        document.addEventListener('visibilitychange',refreshUsed);
      };
      showReward(data);
    } else if(data.count<5){
      invite.insertAdjacentHTML('beforeend','<small>رابط الدعوة الخاص بك</small><bdi dir="ltr"></bdi><div class="ec-actions"><button id="copyReferral" class="ec-primary">نسخ رابط الدعوة</button><a target="_blank" rel="noopener noreferrer">مشاركة عبر واتساب</a></div>');
      invite.querySelector('bdi').textContent=data.url;
      copy(invite.querySelector('button'),data.url);
      invite.querySelector('a').href='https://wa.me/?text='+encodeURIComponent('أدعوك لتجربة اشتراكات أدفانسد برو. افتح الرابط وتسوق ثم استلم طلبك من نفس المتصفح. '+data.url);
    }
  }
  if(actions.inviteRecovery){
    invite.insertAdjacentHTML('beforeend','<details><summary>لديك كود دعوة من صديق؟</summary><form><small>يمكنك إدخاله مرة واحدة خلال أول 24 ساعة من الطلب.</small><input dir="ltr" required pattern="[A-HJ-NP-Za-hj-np-z2-9]{7}" maxlength="7" aria-label="رمز الدعوة" placeholder="ABCD234"><button class="ec-primary">تأكيد الدعوة</button><output role="status"></output></form></details>');
    const form=invite.querySelector('details form');
    form.onsubmit=async event=>{
      event.preventDefault();
      const button=form.querySelector('button');
      if(button.disabled)return;
      button.disabled=true;
      try {form.textContent=(await post('invite-claim',{code:form.querySelector('input').value})).message;}
      catch(error){form.querySelector('output').textContent=error.message;button.disabled=false;}
    };
  }
}

export async function acceptTransfer(portal,ticket){
  portal.innerHTML='<form class="transfer-confirm" dir="rtl"><h2>اعتماد هذا الجهاز</h2><p>سيتم استهلاك فرصة النقل وإلغاء توثيق الجهاز السابق.</p><label>آخر 4 أرقام من جوال الطلب<input required inputmode="numeric" minlength="4" maxlength="4" autocomplete="off"></label><button>تأكيد النقل إلى هذا الجهاز</button><p role="status"></p><a href="/">العودة للاستعلام</a></form>';
  const form=portal.querySelector('form'), status=form.querySelector('[role=status]'), button=form.querySelector('button');
  if(!ticket || Number(ticket.split('.')[1])<=Date.now()){
    button.disabled=true;
    status.textContent='انتهت صلاحية رابط النقل. اطلب رابطًا جديدًا من جهازك الموثّق.';
    return;
  }
  form.onsubmit=async event=>{
    event.preventDefault();
    button.disabled=true;
    status.textContent='جارٍ التحقق…';
    try{
      const {collectDeviceDna}=await import('./device-dna.js');
      const response=await fetch('/api/public/orders/reset-device',{
        method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({...await collectDeviceDna(),transferTicket:ticket,transferConfirmed:true,verificationInput:form.querySelector('input').value})
      });
      const data=await response.json();
      if(!response.ok || !data.allowed || !data.trackingToken){
        status.textContent=data.message || 'تعذّر نقل الجهاز.';
        button.disabled=response.status===410;
        return;
      }
      const {saveBindAnchor}=await import('./device-bind-client.js');
      await saveBindAnchor(data.trackingToken,data.bindAnchor).catch(()=>{});
      location.replace('/'+encodeURIComponent(data.trackingToken));
    }catch{
      status.textContent='تعذّر الاتصال. أعد المحاولة.';
      button.disabled=false;
    }
  };
}
