import { guide, guidedReply, fallbackGuide, labels, limitMessage, clarify, meaningful, redact, matchGuide, unresolved } from './iso-guide.js';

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
export function parseStreamingIsoText(text) {
  return text.replace(/^[ \t]*#{1,6}(?!\d)\s*/gm,'').replace(/#{3,}|\*{3,}/g,'')
    .replace(/\*\*([^*\n]+)\*\*|\*+/g,(_,word)=>word?'**'+word+'**':'');
}
function inline(parent,text) {
  for(const part of text.split(/(\*\*[^*\n]+\*\*|(?:Windows|macOS|iOS|Android|iPadOS)(?: [\d.]+)?(?:\s*•\s*(?:Edge|Chrome|Safari|Firefox))?|[#A-Za-z\d٠-٩]+(?:[-:./_][A-Za-z\d٠-٩]+)*|إظهار البيانات|كلمة المرور|الملف المخصص|الجهاز الموثّق|تسجيل الدخول)/giu)) {
    if(part.startsWith('**') && part.length>4 && part.endsWith('**')) {
      const bold=node('strong');
      inline(bold,part.slice(2,-2));
      parent.append(bold);
    } else if(/[A-Za-z\d٠-٩]/.test(part)) {
      const badge=digits(part);
      if(/^(?:VPN|OTP|#\d+|Windows|Android|iOS|macOS|iPadOS|Chrome|Edge|Safari|Firefox)/i.test(part))badge.classList.add('term');
      parent.append(badge);
    } else if(/^(?:إظهار البيانات|كلمة المرور|الملف المخصص|الجهاز الموثّق|تسجيل الدخول)$/.test(part))parent.append(node('strong','',part));
    else parent.append(part.replaceAll('*',''));
  }
}
export function IsoMessageRenderer(el,text) {
  el.replaceChildren();
  const user=el.classList.contains('user');
  for(const line of parseStreamingIsoText(text).split('\n')) {
    if(!line.trim()) continue;
    const step=!user && line.match(/^\s*([0-9٠-٩]+)[.)]\s+(.+)/);
    const heading=!user && !step && line.match(/^\s*(?:\*\*)?([^:*]{2,32}?)(?:\*\*)?\s*[:：](?:\*\*)?\s*(.*)$/);
    const p=node('div',step?'step':'paragraph');
    if(step) {
      const body=node('span');
      inline(body,step[2]);
      p.append(digits(step[1]),body);
    } else if(heading){
      const label=heading[1].trim();
      const alert=/تنبيه|ملاحظة|تحذير|الحماية|VPN|كلمة المرور|الملف المخصص/.test(label);
      const symbol=alert?'shield':/خطو|الحل|إصلاح/.test(label)?'repair':/نتيجة|تأكيد|نجاح|تمّ/.test(label)?'check':'info';
      p.className=alert?'callout':'section-title';
      const body=node('div');
      body.append(node('b','',label+':'));
      if(heading[2])inline(body,' '+heading[2]);
      p.append(icon(symbol),body);
    } else inline(p,line);
    el.append(p);
  }
}
const paths={
  back:'M4 12h16m-7-7 7 7-7 7',
  info:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 11v5m0-9v.2',
  shield:'M12 2 3.5 5v6Q4 18 12 22q8-4 8.5-11V5ZM12 7v5m0 4v.1',
  check:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M7 12l3.5 3.5L17 9',
  repair:'M20 3l-5 5 1 3 3 1 4-4a7 7 0 0 1-9 7L7 22a3 3 0 0 1-4-4l7-7a7 7 0 0 1 10-8Z',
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
    const caret=node('i','caret');
    const finish=()=>{cancelAnimationFrame(frame);caret.remove();IsoMessageRenderer(el,text);scroll();resolve()};
    if(signal.aborted || matchMedia('(prefers-reduced-motion: reduce)').matches) return finish();
    // Parse once before revealing text so markup, badges and heading icons never change mid-word.
    IsoMessageRenderer(el,text);
    const walker=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);
    const segments=[];
    for(let leaf=walker.nextNode();leaf;leaf=walker.nextNode()){
      if(!leaf.length)continue;
      segments.push({leaf,chars:Array.from(leaf.data)});
      leaf.data='';
    }
    for(const child of el.children)child.hidden=true;
    for(const part of el.querySelectorAll('bdi'))part.hidden=true;
    signal.addEventListener('abort',finish,{once:true});
    let last=0,index=0,offset=0;
    function draw(now) {
      start??=now;
      const count=1+Math.floor((now-start)*.048);
      if(count!==last){
        while(last<count && index<segments.length){
          const {leaf,chars}=segments[index];
          for(let p=leaf.parentElement;p && p!==el;p=p.parentElement)p.hidden=false;
          leaf.appendData(chars[offset++]);
          leaf.after(caret);
          last++;
          if(offset===chars.length){index++;offset=0}
        }
        if(index===segments.length){signal.removeEventListener('abort',finish);return finish()}
        scroll();
      }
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
  nav.append(button('المحادثات السابقة',()=>historyView()),button('+ محادثة جديدة',newChat,'blue'));
  const quickPanel=node('div','log quick-panel');
  quickPanel.id='iso-quick-panel';
  quickPanel.hidden=true;
  const back=button('',()=>showQuick(quickPanel.hidden),'quick-back');
  const backLabel=node('span','','العودة للمشاكل السريعة');
  back.append(icon('back'),backLabel);
  back.setAttribute('aria-controls',quickPanel.id);
  back.setAttribute('aria-expanded','false');
  back.hidden=true;
  modal.append(head,nav,back,quickPanel,log,jump,composer);
  const lifetime=new AbortController(),opts={signal:lifetime.signal};
  let id=crypto.randomUUID(),last='',run,follow=true,history=false,version=0,next=0,current='',limited=false;
  const drafts=new Map(),topics=new Map();
  // Only public guide references go in session storage. Personal turns live on the server.
  const guideKey='iso-guides:'+portalName+':'+ref;
  const guides=new Map();
  function validGuide(e){
    return e && (Object.hasOwn(labels,e.state)||e.state==='device_mismatch') && Number.isInteger(e.chip) &&
      guide(e.state,anime)[e.chip] && Number.isInteger(e.after) && e.after>=0 && e.after<=20 && Number.isFinite(e.time);
  }
  if(ref && !local)try {
    const rows=JSON.parse(sessionStorage.getItem(guideKey)||'[]');
    for(const [key,entries] of rows.slice(-12)){
      const valid=entries.slice(-20).filter(validGuide);
      if(valid.length)guides.set(key,valid);
    }
  }catch{}
  function persistGuides(){
    if(ref && !local)try{sessionStorage.setItem(guideKey,JSON.stringify([...guides].slice(-12)))}catch{}
  }
  const savedCounts=new Map();
  function mergeGuides(chats){
    const lookup=new Map(chats.map(chat=>[chat.id,chat]));
    for(const [key,entries] of guides){
      let chat=lookup.get(key);
      if(!chat){
        if(entries.some(e=>e.after>0 || e.linked))continue;
        chat={id:key,created:entries[0].time,messages:[],deviceOnly:true};
        chats.push(chat);
      }
      const count=chat.messages.length;
      savedCounts.set(key,count);
      for(const entry of [...entries].reverse()){
        const [question,answer]=guide(entry.state,anime)[entry.chip];
        chat.messages.splice(entry.after,0,{role:'user',content:question},{role:'assistant',content:guidedReply(answer)});
      }
      const latest=entries.at(-1);
      if(latest.after===count && latest.state===state())topics.set(key,latest.chip);
    }
  }
  let channel;
  if(ref && !local && typeof BroadcastChannel==='function')try{
    channel=new BroadcastChannel('iso:'+ref);
    channel.onmessage=({data})=>{
      if(!['saved','deleted','guide'].includes(data?.event) || typeof data.id!=='string')return;
      if(data.event==='guide' && validGuide(data.entry))rememberGuide(data.id,data.entry);
      if(data.event==='saved')linkGuides(data.id);
      if(data.event==='deleted'){
        forget(data.id);
        if(id===data.id){
          if(history){
            log.querySelector('.resume-chat')?.remove();
            id=crypto.randomUUID();
          }else{
            input.value='';
            reset();
            id=crypto.randomUUID();
            welcome();
            notice.textContent='حُذفت المحادثة من تبويب آخر.';
          }
        }
      }
      if(history)void historyView(true);
    };
  }catch{}
  function rememberGuide(key,entry){
    const entries=guides.get(key)||[];
    entries.push(entry);
    guides.delete(key);
    guides.set(key,entries.slice(-20));
    if(guides.size>12)guides.delete(guides.keys().next().value);
    persistGuides();
  }
  function linkGuides(key){
    if(!guides.has(key))return;
    for(const entry of guides.get(key))entry.linked=true;
    persistGuides();
  }
  function forget(key){
    guides.delete(key);persistGuides();
    savedCounts.delete(key);drafts.delete(key);topics.delete(key);
  }
  host.dispose=()=>{channel?.close();channel=null;lifetime.abort();run?.abort();if(modal.open)modal.close()};
  const api=async(op,extra={},signal=lifetime.signal)=>{
    const request=new AbortController(),abort=()=>request.abort();
    if(signal.aborted)abort();
    signal.addEventListener('abort',abort,{once:true});
    const timer=setTimeout(abort,23000);
    try {
      const response=await fetch('/api/public/track?_route=iso',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({op,token,id,...extra}),signal:request.signal,keepalive:op==='support'});
      if(response.status===403) return {status:'denied'};
      if(!response.ok) throw new Error();
      return await response.json();
    } finally {clearTimeout(timer);signal.removeEventListener('abort',abort)}
  };
  function whatsapp(inside,issues) {
    const summary=inside && (issues || last) ? '\n'+(issues||[last]).map(s=>redact(s).slice(0,80)).join(' • ') : '';
    const message='مرحباً، أحتاج مساعدة في طلب '+(ref?'رقم #'+ref:'')+' (البوابة: '+portalName+
      (inside?' | الحالة: '+labels[state()]:'')+')'+summary;
    return 'https://wa.me/'+String(phone||'').replace(/\D/g,'')+'?text='+encodeURIComponent(message);
  }
  function setupLink(a,inside,issues) {
    a.href=whatsapp(inside,issues);a.target='_blank';a.rel='noopener noreferrer';
    a.onclick=()=>{
      a.href=whatsapp(inside,issues);
      if(inside && !local) void api('support').catch(()=>{});
    };
    return a;
  }
  setupLink(link,false);
  if(!phone) fetch('/api/public/system-settings',{signal:lifetime.signal}).then(r=>r.json()).then(data=>{
    phone=data.supportWhatsapp;link.href=whatsapp(false);
  }).catch(()=>{});
  const support=issues=>setupLink(node('a','green','تواصل مع الدعم الفني 💬'),true,issues);
  function sync() {
    const s=state();
    if(current!==s){
      current=s;
      sub.replaceChildren(digits(ref?'#'+ref:'—'),' · '+labels[s]);
      if(!quickPanel.hidden) welcome(quickPanel);
      else if(!history && log.querySelector('.chip')) welcome();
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
  function scroll(){if(follow && !log.hidden){log.scrollTop=log.scrollHeight;jump.hidden=true}}
  log.onscroll=()=>{if(!log.hidden){follow=log.scrollHeight-log.scrollTop-log.clientHeight<14;jump.hidden=follow}};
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
  const focus=()=>{if(matchMedia('(min-width:744px)').matches && !history && !limited && quickPanel.hidden)input.focus({preventScroll:true})};
  function open(){
    sync();modal.showModal();viewport();focus();scroll();
  }
  // A temporary close must not cancel a pending save. Stop still cancels explicitly.
  input.onkeydown=e=>{
    if(e.key==='Enter' && !e.shiftKey && !e.isComposing && matchMedia('(min-width:744px)').matches){
      e.preventDefault();void submit(input.value);
    }
  };
  const network=()=>notice.textContent=navigator.onLine?'':'الاتصال منقطع. يمكنك إعادة الإرسال عند عودته.';
  window.addEventListener('online',network,opts);window.addEventListener('offline',network,opts);network();
  let readingPosition=0;
  function showQuick(show) {
    if(show===(!quickPanel.hidden))return;
    if(show)readingPosition=log.scrollTop;
    quickPanel.hidden=!show;
    log.hidden=show;
    back.setAttribute('aria-expanded',String(show));
    backLabel.textContent=show?'العودة للمحادثة':'العودة للمشاكل السريعة';
    jump.hidden=show || follow;
    if(show){
      welcome(quickPanel);
      quickPanel.scrollTop=0;
    }else{
      quickPanel.replaceChildren();
      log.scrollTop=follow?log.scrollHeight:readingPosition;
    }
  }
  function welcome(panel=log) {
    panel.replaceChildren(node('h3','','كيف أقدر أساعدك في طلبك؟'));
    guide(state(),anime).forEach(([q,a],index)=>{
      if(a===limitMessage){const item=support();item.classList.add('chip');panel.append(item)}
      else {
        const item=button(q,()=>submit(q,index),'chip');
        item.disabled=Boolean(run);
        panel.append(item);
      }
    });
    panel.append(node('small','','لا تشارك كلمة المرور أو رمز التحقق في المحادثة.'));
  }
  function toolsFor(box,text,escalate=false,issues) {
    const tools=node('div','tools');
    const action=(label,fn)=>tools.append(button(label,()=>{modal.close();fn()},'blue'));
    const gate=document.getElementById('credentialGate');
    if(state()==='device_mismatch_can_rebind' && rebind) action('بدء إعادة التوثيق',rebind);
    else if(state()==='awaiting_otp_approval' && refresh) action('تحديث حالة التفعيل ↻',refresh);
    else if(state()==='active_delivered' && gate && !gate.hidden && /بيانات|خزنة|دخول|كلمة المرور/.test(text))
      action('إظهار البيانات الآن',()=>{gate.scrollIntoView({block:'center'});gate.querySelector('[data-phone-last4]')?.focus()});
    else if(troubleshoot && /الدخول|الحساب/.test(text)) action('فحص مشكلة الدخول',troubleshoot);
    if(issues || escalate || /الدعم|فريق المساعدة|خدمة العملاء|المراجعة اليدوية/.test(text)) tools.append(support(issues));
    const c=button('نسخ',()=>copy(text.replaceAll('*',''),c),'copy');
    tools.append(c);box.append(tools);scroll();
  }
  function bubble(text,user=false) {
    back.hidden=history;
    const box=node('div',user?'bubble user':'bubble');
    IsoMessageRenderer(box,text);log.append(box);
    if(user)last=text;
    else if(text)toolsFor(box,text);
    scroll();return box;
  }

  function reset(showHistory=false) {
    showQuick(false);back.hidden=true;
    version++;run?.abort();run=null;
    for(const item of nav.children)item.disabled=false;
    if(!history)drafts.set(id,input.value);
    input.value='';
    history=showHistory;limited=false;composer.hidden=history;send.hidden=false;stop.hidden=true;
    follow=true;jump.hidden=true;log.replaceChildren();last='';network();
  }
  function block(text=limitMessage) {
    limited=true;composer.hidden=true;bubble(text);
  }
  function select(chat) {
    reset();id=chat.id;input.value=drafts.get(id)||'';
    for(const m of chat.messages) bubble(m.content,m.role==='user');
    if(chat.closed)block();
    focus();
  }
  async function historyView(refresh=false) {
    if((history && refresh!==true) || run)return;
    const resume=history && log.querySelector('.resume-chat');
    const previous={id,children:[...log.childNodes],last,limited};
    reset(true);
    const view=version;
    if(resume)log.append(resume);
    else if(refresh!==true && previous.children.length && !previous.children.some(el=>el.classList?.contains('row'))) {
      log.append(button('العودة للمحادثة',()=>{
        reset();id=previous.id;input.value=drafts.get(id)||'';last=previous.last;
        log.replaceChildren(...previous.children.filter(el=>!el.classList?.contains('pending')));
        back.hidden=!log.querySelector('.bubble');
        composer.hidden=limited=previous.limited;focus();scroll();
      },'resume-chat'));
    }
    if(local){bubble('أكّد ملكية الطلب أولاً لفتح المحادثات المحفوظة، أو تواصل مع الدعم الفني.');return}
    try {
      const data=await api('list');
      if(view!==version)return;
      if(data.status==='denied')return block('أعد توثيق جهازك لمتابعة المحادثات، أو تواصل مع الدعم الفني.');
      for(const chat of data.chats)savedCounts.set(chat.id,chat.messages.length);
      mergeGuides(data.chats);
      if(!data.chats.length)log.append(node('p','muted','لا توجد محادثات محفوظة.'));
      for(const chat of data.chats) {
        const item=node('div','row'),title=button(chat.messages[0].content.slice(0,42),()=>select(chat));
        title.append(node('small','',(chat.deviceOnly?'مساعدة سريعة في هذا التبويب · ':'')+new Date(chat.created).toLocaleString('ar-SA')));
        const hide=button('حذف',()=>{
          const cancel=button('تراجع',()=>item.replaceChildren(title,hide));
          const confirm=button('تأكيد الحذف',async()=>{
            confirm.disabled=cancel.disabled=true;
            try {
              if(!chat.deviceOnly && (await api('hide',{id:chat.id})).status!=='ok')throw new Error();
              forget(chat.id);
              channel?.postMessage({event:'deleted',id:chat.id});
              if(view!==version)return;
              if(id===chat.id){id=crypto.randomUUID();log.firstElementChild?.closest('button')?.remove()}
              item.remove();
              if(!log.querySelector('.row'))log.append(node('p','muted','لا توجد محادثات محفوظة.'));
            } catch {confirm.disabled=cancel.disabled=false;if(view===version)bubble('تعذّر الحذف. حاول مجدداً أو تواصل مع الدعم الفني.')}
          });
          item.replaceChildren(node('span','','حذف نهائي؟ لن تتمكن من استرجاع الرسائل.'),cancel,confirm);
        });
        item.append(title,hide);log.append(item);
      }
    } catch {if(view===version)bubble('تعذّر تحميل السجل. أعد المحاولة أو تواصل مع الدعم الفني.')}
  }
  async function newChat() {
    if(run)return;
    reset();id=crypto.randomUUID();const view=version;
    welcome();focus();
    if(!local)try {
      const data=await api('list');
      if(view===version && !run && !last && data.available===false){log.replaceChildren();block()}
    }catch {}
  }
  async function submit(raw,chip,nonce=crypto.randomUUID(),retryBox) {
    if(run || history || (limited && chip===undefined))return;
    const text=redact(raw.trim());
    if(!raw.trim())return;
    const issues=!retryBox && unresolved(last) && unresolved(text)?[last,text]:undefined;
    const match=chip===undefined ? matchGuide(text,state()) : {state:state(),chip};
    const invalid=chip===undefined && (!meaningful(text.replaceAll('[محجوب]','')) || (!retryBox && text===last));
    if(!match && !issues && !invalid && Date.now()<next){notice.textContent='انتظر لحظة ثم أعد الإرسال.';setTimeout(network,1100);return}
    if(!quickPanel.hidden){follow=true;showQuick(false)}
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
    for(const item of nav.children)item.disabled=true;
    const signal=controller.signal;
    send.hidden=true;stop.hidden=false;
    const box=bubble('');box.classList.add('pending');
    box.textContent='إيسو يراجع حالة طلبك…';
    scroll();
    const animate=async (answer,escalate=false)=>{
      box.classList.remove('pending');
      await typing(box,answer,signal,scroll);
      toolsFor(box,answer,escalate,issues);
    };
    let saved=false;
    async function retry(reason) {
      box.classList.remove('pending');
      const fallback=signal.aborted ? reason : reason+'\n'+guidedReply(fallbackGuide(state(),anime,text,host.otpExpired?.()));
      await typing(box,fallback,signal,scroll);
      toolsFor(box,fallback,true);
      box.append(button('إعادة الإرسال ↻',()=>submit(text,chip,nonce,box)));
      scroll();
    }
    async function quickReply(topic){
      const answer=guidedReply(guide(topic.state,anime)[topic.chip][1]);
      if(local)return animate(answer);
      if(topic.state===state())topics.set(id,topic.chip);
      else topics.delete(id);
      const entry={state:topic.state,chip:topic.chip,after:savedCounts.get(id)||0,time:Date.now()};
      rememberGuide(id,entry);
      channel?.postMessage({event:'guide',id,entry});
      return animate(answer);
    }
    try {
      if(issues)return await animate('المشكلة ما زالت مستمرة بعد المحاولة. تواصل مع الدعم الفني لمراجعة طلبك، وأرفقت ملخص المحاولتين في زر التواصل.');
      if(invalid){last=previous;return await animate(clarify)}
      if(match)return await quickReply(match);
      if(local) return await animate(guidedReply(fallbackGuide(state(),anime,text,host.otpExpired?.()))+'\nأكّد ملكيتك لمتابعة المحادثة أو تواصل مع الدعم الفني.');
      if(!navigator.onLine)throw new Error();
      next=Date.now()+3000;
      const data=await api('send',{message:text,nonce,chip:topics.get(id)},signal);
      if(signal.aborted)throw new Error();
      if(data.status==='guide')return await quickReply(data);
      if(data.status==='local')return await animate(guidedReply(fallbackGuide(state(),anime,text,host.otpExpired?.())),true);
      if(data.status==='limit'){box.remove();return block()}
      if(data.status==='denied'){box.remove();return block('انتهت الجلسة أو تغيّر الجهاز. أعد التوثيق أو تواصل مع الدعم الفني.')}
      if(data.status==='duplicate')return await animate(clarify);
      if(data.status!=='saved')throw new Error();
      saved=true;
      channel?.postMessage({event:'saved',id});
      savedCounts.set(id,data.messages.length);
      linkGuides(id);
      topics.delete(id);
      await animate(data.messages.at(-1).content);
      if(data.closed && run===controller)block();
    } catch {
      if(run!==controller || saved)return;
      await retry(signal.aborted?'توقف الإرسال.':navigator.onLine?'تعذّر الحصول على رد مباشر. يمكنك إعادة الإرسال.':'الاتصال منقطع. أعد الإرسال عند عودة الشبكة.');
    } finally {
      if(run===controller){
        run=null;send.hidden=false;stop.hidden=true;
        for(const item of nav.children)item.disabled=false;
        quickPanel.querySelectorAll('button.chip').forEach(item=>{item.disabled=false});
        scroll();
      }
    }
  }
  sync();welcome();
}
