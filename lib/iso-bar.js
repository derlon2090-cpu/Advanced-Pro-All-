import { guide, labels, limitMessage, clarify, meaningful, redact } from './iso-guide.js';

function node(tag,cls='',text='') {
  const el=document.createElement(tag);
  el.className=cls;
  el.textContent=text;
  return el;
}
function button(title,fn,cls='') {
  const el=node('button',cls,title);
  el.type='button';
  el.onclick=fn;
  return el;
}
function digits(value) {
  const el=node('bdi','tabular-nums',value);
  el.dir='ltr';
  return el;
}
function inline(parent,text) {
  for(const part of text.split(/(\*\*[^*\n]+\*\*|[#A-Za-z\d٠-٩]+(?:[-:./_][A-Za-z\d٠-٩]+)*)/gu)) {
    if(part.startsWith('**') && part.length>4 && part.endsWith('**')) {
      const bold=node('strong');
      inline(bold,part.slice(2,-2));
      parent.append(bold);
    } else if(/[A-Za-z\d٠-٩]/.test(part)) parent.append(digits(part));
    else parent.append(part.replaceAll('*',''));
  }
}
export function IsoMessageRenderer(el,text) {
  el.replaceChildren();
  for(const line of text.split('\n')) {
    if(!line.trim()) continue;
    const step=line.match(/^\s*([0-9٠-٩]+)[.)]\s+(.+)/);
    const p=node('div',step?'step':'');
    if(step) {
      const body=node('span');
      inline(body,step[2]);
      p.append(digits(step[1]),body);
    } else inline(p,line);
    el.append(p);
  }
}
const paths={
  receipt:'M5 3l2 2 3-2 2 2 3-2 2 2 2-2v18l-2-2-2 2-3-2-2 2-3-2-2 2zM9 9h6M9 13h6',
  inquiry:'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6',
  chat:'M6 19l-4 2 1.6-5A9.5 9.5 0 1 1 6 19M8 10h8m-8 4h5',
  ban:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M6 6l12 12'
};
function icon(name) {
  if(name==='iso' || name==='brand'){
    const image=node('img',name==='iso'?'iso-mark':'brand-mark');
    image.src=name==='iso'?'/assets/iso-assistant.svg':'/assets/bawaba-favicon.png';
    image.alt='';
    return image;
  }
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('viewBox','0 0 24 24');
  svg.setAttribute('aria-hidden','true');
  const p=document.createElementNS(svg.namespaceURI,'path');
  p.setAttribute('d',paths[name]);
  svg.append(p);
  return svg;
}
async function copy(value,el) {
  const old=el.cloneNode(true);
  try { await navigator.clipboard.writeText(value); el.textContent='تم النسخ ✓'; }
  catch { el.textContent='تعذّر النسخ'; }
  setTimeout(()=>el.replaceChildren(...old.childNodes),1400);
}
function typing(el,text,signal,scroll) {
  return new Promise(resolve=>{
    let frame,start;
    const finish=()=>{cancelAnimationFrame(frame);IsoMessageRenderer(el,text);scroll();resolve()};
    if(signal.aborted || matchMedia('(prefers-reduced-motion: reduce)').matches) return finish();
    signal.addEventListener('abort',finish,{once:true});
    let last=0;
    function draw(now) {
      start??=now;
      const count=1+Math.floor((now-start)*.034);
      if(count>=text.length){signal.removeEventListener('abort',finish);return finish()}
      if(count!==last){IsoMessageRenderer(el,text.slice(0,count));scroll();last=count}
      frame=requestAnimationFrame(draw);
    }
    frame=requestAnimationFrame(draw);
  });
}
class IsoBar extends HTMLElement {
  disconnectedCallback(){this.dispose?.()}
}
if(!customElements.get('iso-bar')) customElements.define('iso-bar',IsoBar);
if(!customElements.get('iso-help')) customElements.define('iso-help',class extends IsoBar {});

export function mountIso(host,{token,number,anime=false,phone='',state,refresh,rebind,troubleshoot,local=false,inlineHelp=false}) {
  if(!host) return;
  host.dispose?.();
  const root=host.shadowRoot || host.attachShadow({mode:'open'});
  const css=node('link');
  css.rel='stylesheet';css.href='/lib/iso.css';
  const footer=node('footer'),bar=node('div','bar'),info=node('div','info'),actions=node('div','actions');
  const modal=node('dialog');
  modal.setAttribute('aria-label','المساعد الذكي - إيسو');
  root.replaceChildren(css,footer,modal);
  footer.append(bar);
  const brand=node('div','brand'),word=node('span','','أدفانسد برو');
  word.append(node('small','','ADVANCED PRO'));
  brand.append(icon('brand'),word);
  const ref=String(number||'').replace(/\D/g,'');
  const order=button('',()=>copy(ref,order),'order');
  order.disabled=!ref;
  order.title='نسخ رقم الطلب';
  order.append(icon('receipt'),node('span','desktop','الطلب:'),digits(ref?'#'+ref:'—'));
  const portalName=anime?'كرانشي رول':'الاستعلام';
  const portal=node('span','portal');
  const mark=anime?node('img'):icon('inquiry');
  if(anime){mark.src='/icons/crunchyroll.svg';mark.alt=''}
  portal.append(mark,node('span','desktop','البوابة:'),portalName);
  const warning=node('span','warn desktop','تحذير: يُمنع استخدام VPN');
  const compact=node('span','warn mobile','يُمنع VPN');
  warning.prepend(icon('ban'));compact.prepend(icon('ban'));
  info.append(brand,order,portal,compact);
  const launch=node('div','launch'),trigger=button('المساعد الذكي - إيسو',open,'blue');
  trigger.prepend(icon('iso'));
  launch.append(trigger);
  const link=node('a','green');
  link.append(icon('chat'),node('span','desktop','تواصل مع الدعم الفني'),node('span','mobile','الدعم الفني'));
  actions.append(launch,link,warning);
  const copyright=node('span','copyRight','© 2026 Advanced Pro');
  copyright.dir='ltr';
  bar.append(info,actions,copyright);
  // Verification can be embedded in a public lookup form. Keep its footer intact.
  if(inlineHelp)footer.replaceWith(launch);

  const head=node('header'),title=node('div'),sub=node('small');
  title.append(node('strong','','المساعد الذكي - إيسو'),sub);
  const close=button('×',()=>modal.close(),'close');
  close.setAttribute('aria-label','إغلاق');
  close.title='إغلاق';
  trigger.setAttribute('aria-haspopup','dialog');
  head.append(icon('iso'),title,close);
  const nav=node('nav'),log=node('div','log'),jump=button('↓ العودة لآخر رد',()=>{follow=true;scroll()},'jump');
  jump.hidden=true;
  const composer=node('div','composer'),notice=node('div','notice'),row=node('div','row');
  notice.setAttribute('role','status');
  const input=node('textarea');
  input.rows=1;input.maxLength=300;input.placeholder='اكتب مشكلتك دون بيانات سرية…';
  input.setAttribute('aria-label','رسالتك');
  const send=button('إرسال',()=>submit(input.value),'blue'),stop=button('إيقاف ⏹',()=>run?.abort());
  stop.hidden=true;
  row.append(input,send,stop);composer.append(notice,row);
  nav.append(button('المحادثات السابقة',historyView),button('+ محادثة جديدة',newChat,'blue'));
  modal.append(head,nav,log,jump,composer);
  const lifetime=new AbortController(),opts={signal:lifetime.signal};
  let id=crypto.randomUUID(),last='',run,follow=true,history=false,version=0,next=0,current='',limited=false;
  const drafts=new Map();
  host.dispose=()=>{lifetime.abort();run?.abort();if(modal.open)modal.close()};
  const api=async(op,extra={},signal=lifetime.signal)=>{
    const response=await fetch('/api/public/track?_route=iso',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({op,token,id,...extra}),signal:AbortSignal.any([signal,AbortSignal.timeout(23000)]),keepalive:op==='support'});
    if(response.status===403) return {status:'denied'};
    if(!response.ok) throw new Error();
    return response.json();
  };
  function whatsapp(inside) {
    const summary=inside && last ? '\n'+redact(last).slice(0,80) : '';
    const message='مرحباً، أحتاج مساعدة في طلب '+(ref?'رقم #'+ref:'')+' (البوابة: '+portalName+
      (inside?' | الحالة: '+labels[state()]:'')+')'+summary;
    return 'https://wa.me/'+String(phone||'').replace(/\D/g,'')+'?text='+encodeURIComponent(message);
  }
  function setupLink(a,inside) {
    a.href=whatsapp(inside);a.target='_blank';a.rel='noopener noreferrer';
    a.onclick=()=>{
      a.href=whatsapp(inside);
      if(inside && !local) void api('support').catch(()=>{});
    };
    return a;
  }
  setupLink(link,false);
  if(!phone) fetch('/api/public/system-settings',{signal:lifetime.signal}).then(r=>r.json()).then(data=>{
    phone=data.supportWhatsapp;link.href=whatsapp(false);
  }).catch(()=>{});
  const support=()=>setupLink(node('a','green','تواصل مع الدعم الفني 💬'),true);
  function sync() {
    const s=state();
    if(current!==s){
      current=s;
      sub.replaceChildren(digits(ref?'#'+ref:'—'),' · '+labels[s]);
      if(!history && log.querySelector('.chip')) welcome();
    }
    if(s.startsWith('device_mismatch') || host.otpExpired?.()) {
      try {
        if(sessionStorage.getItem('iso-hint') || host.hidden) return;
        sessionStorage.setItem('iso-hint','1');
        const hint=node('span','hint','تحتاج مساعدة سريعة؟');
        launch.append(hint);setTimeout(()=>hint.remove(),5000);
      } catch {}
    }
  }
  host.syncIso=sync;
  function scroll(){if(follow){log.scrollTop=log.scrollHeight;jump.hidden=true}}
  log.onscroll=()=>{follow=log.scrollHeight-log.scrollTop-log.clientHeight<14;jump.hidden=follow};
  function viewport(){
    const v=window.visualViewport;
    if(!v || !modal.open)return;
    modal.style.setProperty('--vh',v.height+'px');
    modal.style.setProperty('--top',v.offsetTop+'px');
    modal.style.setProperty('--lift',Math.max(0,innerHeight-v.height-v.offsetTop)+'px');
    scroll();
  }
  window.visualViewport?.addEventListener('resize',viewport,opts);
  window.visualViewport?.addEventListener('scroll',viewport,opts);
  const focus=()=>{if(matchMedia('(min-width:744px)').matches && !history && !limited)input.focus({preventScroll:true})};
  function open(){
    sync();modal.showModal();viewport();focus();scroll();
  }
  modal.onclose=()=>{run?.abort()};
  input.onkeydown=e=>{
    if(e.key==='Enter' && !e.shiftKey && !e.isComposing && matchMedia('(min-width:744px)').matches){
      e.preventDefault();void submit(input.value);
    }
  };
  const network=()=>notice.textContent=navigator.onLine?'':'الاتصال منقطع. يمكنك إعادة الإرسال عند عودته.';
  window.addEventListener('online',network,opts);window.addEventListener('offline',network,opts);network();
  function welcome() {
    log.replaceChildren(node('h3','','كيف أقدر أساعدك في طلبك؟'));
    guide(state(),anime).forEach(([q,a],index)=>{
      if(a===limitMessage){const item=support();item.classList.add('chip');log.append(item)}
      else log.append(button(q,()=>submit(q,index),'chip'));
    });
    log.append(node('small','','لا تشارك كلمة المرور أو رمز التحقق في المحادثة.'));
  }
  function toolsFor(box,text,escalate=false) {
    const tools=node('div','tools');
    const action=(label,fn)=>tools.append(button(label,()=>{modal.close();fn()},'blue'));
    const gate=document.getElementById('credentialGate');
    if(state()==='device_mismatch_can_rebind' && rebind) action('بدء إعادة التوثيق',rebind);
    else if(state()==='awaiting_otp_approval' && refresh) action('تحديث حالة التفعيل ↻',refresh);
    else if(state()==='active_delivered' && gate && !gate.hidden && /بيانات|خزنة|دخول|كلمة المرور/.test(text))
      action('إظهار البيانات الآن',()=>{gate.scrollIntoView({block:'center'});gate.querySelector('[data-phone-last4]')?.focus()});
    else if(troubleshoot && /الدخول|الحساب/.test(text)) action('فحص مشكلة الدخول',troubleshoot);
    if(escalate || /الدعم|فريق المساعدة|خدمة العملاء|المراجعة اليدوية/.test(text)) tools.append(support());
    const c=button('نسخ',()=>copy(text.replaceAll('*',''),c),'copy');
    tools.append(c);box.append(tools);scroll();
  }
  function bubble(text,user=false) {
    const box=node('div',user?'bubble user':'bubble');
    IsoMessageRenderer(box,text);log.append(box);
    if(user)last=text;
    else if(text)toolsFor(box,text);
    scroll();return box;
  }

  function reset(showHistory=false) {
    version++;run?.abort();run=null;
    drafts.set(id,input.value);input.value='';
    history=showHistory;limited=false;composer.hidden=history;send.hidden=false;stop.hidden=true;
    follow=true;jump.hidden=true;log.replaceChildren();last='';network();
  }
  function block(text=limitMessage) {
    limited=true;composer.hidden=true;bubble(text);
  }
  function select(chat) {
    reset();id=chat.id;input.value=drafts.get(id)||'';
    for(const m of chat.messages) bubble(m.content,m.role==='user');
    focus();
  }
  async function historyView() {
    if(history)return;
    const previous={id,children:[...log.childNodes],last,limited};
    reset(true);
    const view=version;
    if(previous.children.length && !previous.children.some(el=>el.classList?.contains('row'))) {
      log.append(button('العودة للمحادثة',()=>{
        reset();id=previous.id;input.value=drafts.get(id)||'';last=previous.last;
        log.replaceChildren(...previous.children.filter(el=>!el.classList?.contains('pending')));
        composer.hidden=limited=previous.limited;focus();scroll();
      }));
    }
    if(local){bubble('أكّد ملكية الطلب أولاً لفتح المحادثات المحفوظة، أو تواصل مع الدعم الفني.');return}
    try {
      const data=await api('list');
      if(view!==version)return;
      if(data.status==='denied')return block('أعد توثيق جهازك لمتابعة المحادثات، أو تواصل مع الدعم الفني.');
      if(!data.chats.length)log.append(node('p','muted','لا توجد محادثات محفوظة.'));
      for(const chat of data.chats) {
        const item=node('div','row'),title=button(chat.messages[0].content.slice(0,42),()=>select(chat));
        title.append(node('small','',new Date(chat.created).toLocaleString('ar-SA')));
        const hide=button('حذف',()=>{
          const cancel=button('تراجع',()=>item.replaceChildren(title,hide));
          const confirm=button('تأكيد الحذف',async()=>{
            confirm.disabled=true;
            try {
              const data=await api('hide',{id:chat.id});
              if(data.status!=='ok')throw new Error();
              drafts.delete(chat.id);
              if(id===chat.id){id=crypto.randomUUID();log.firstElementChild?.closest('button')?.remove()}
              item.remove();
            } catch {confirm.disabled=false;bubble('تعذّر الحذف. حاول مجدداً أو تواصل مع الدعم الفني.')}
          });
          item.replaceChildren(node('span','','حذف المحادثة؟'),cancel,confirm);
        });
        item.append(title,hide);log.append(item);
      }
    } catch {if(view===version)bubble('تعذّر تحميل السجل. أعد المحاولة أو تواصل مع الدعم الفني.')}
  }
  async function newChat() {
    reset();id=crypto.randomUUID();const view=version;
    welcome();focus();
    if(!local)try {
      const data=await api('list');
      if(view===version && !run && !last && data.available===false){log.replaceChildren();block()}
    }catch {}
  }
  async function submit(raw,chip,nonce=crypto.randomUUID(),retryBox) {
    if(run || history || limited)return;
    const text=redact(raw.trim());
    if(!raw.trim())return;
    const invalid=!meaningful(text.replaceAll('[محجوب]','')) || (!retryBox && text===last);
    if(!invalid && Date.now()<next){notice.textContent='انتظر لحظة ثم أعد الإرسال.';setTimeout(network,1100);return}
    if(!retryBox && chip===undefined) input.value='';
    if(log.querySelector('.chip'))log.replaceChildren();
    if(retryBox){
      retryBox.previousElementSibling?.remove();
      retryBox.remove();
    }
    const previous=last;
    bubble(text||'…',true);
    const controller=new AbortController();
    run=controller;
    const signal=controller.signal;
    send.hidden=true;stop.hidden=false;
    const box=bubble('');box.classList.add('pending');
    box.textContent='إيسو يراجع حالة طلبك…';
    scroll();
    const animate=async answer=>{
      box.classList.remove('pending');
      await typing(box,answer,signal,scroll);
      toolsFor(box,answer);
    };
    let saved=false;
    function retry(reason) {
      box.classList.remove('pending');
      const choices=guide(state(),anime);
      const fallback=reason+'\n'+choices[host.otpExpired?.()?1:0][1];
      IsoMessageRenderer(box,fallback);
      toolsFor(box,fallback,true);
      box.append(button('إعادة الإرسال ↻',()=>submit(text,chip,nonce,box)));
      scroll();
    }
    try {
      if(invalid){last=previous;return await animate(clarify)}
      const quick=chip!==undefined;
      if(local) return await animate(quick?guide(state(),anime)[chip][1]:guide(state(),anime)[0][1]+'\nأكّد ملكيتك لمتابعة المحادثة أو تواصل مع الدعم الفني.');
      if(!navigator.onLine && !quick)throw new Error();
      next=Date.now()+3000;
      if(quick) {
        const answer=guide(state(),anime)[chip][1];
        const animation=animate(answer);
        const data=await api('quick',{chip,nonce},signal).catch(()=>null);
        await animation;
        if(run!==controller)return;
        if(data?.status==='limit'){box.remove();return block()}
        if(data?.status!=='saved'){
          box.append(node('small','muted','لم يُحفظ الرد. تحقّق من اتصالك وتوثيق جهازك.'));
          if(data?.status==='denied')box.append(support());
          else box.append(button('إعادة الإرسال ↻',()=>submit(text,chip,nonce,box)));
          scroll();
        }
        return;
      }
      const data=await api('send',{message:text,nonce},signal);
      if(signal.aborted)throw new Error();
      if(data.status==='limit'){box.remove();return block()}
      if(data.status==='denied'){box.remove();return block('انتهت الجلسة أو تغيّر الجهاز. أعد التوثيق أو تواصل مع الدعم الفني.')}
      if(data.status==='duplicate')return await animate(clarify);
      if(data.status!=='saved')throw new Error();
      saved=true;
      await animate(data.messages.at(-1).content);
    } catch {
      if(run!==controller || saved)return;
      retry(signal.aborted?'توقف الإرسال.':'تعذّر الاتصال حالياً. جرّب هذه الخطوات أو أعد الإرسال.');
    } finally {
      if(run===controller){run=null;send.hidden=false;stop.hidden=true;scroll()}
    }
  }
  sync();welcome();
}
