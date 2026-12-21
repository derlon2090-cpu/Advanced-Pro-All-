const find=s=>document.querySelector(s);
const form=find('form'),input=find('input'),output=find('output'),copy=find('section button'),msg=find('#msg');
const setKeyVisible=attachKeyEye(input);
const end=Number(document.body.dataset.end);
let offset=Number(document.body.dataset.now)-Date.now();
const syncedTime=()=>Date.now()+offset;
let make,expires=0,revision=0,busy=false,auto;
function clear(){
  revision++;make=null;expires=0;clearTimeout(auto);
  output.textContent='••• •••';msg.textContent='';copy.disabled=true;copy.textContent='نسخ الرمز';
  find('section small').textContent='';find('progress').value=0;
}
let closed=false,checking=false;
async function check(){
  if(closed||checking)return;
  checking=true;
  try{
    const url=new URL(location.href);
    url.searchParams.set('check','1');
    const start=Date.now();
    const r=await fetch(url,{cache:'no-store',credentials:'omit',signal:AbortSignal.timeout(4000)});
    if(!r.ok)return closePage();
    const data=await r.json();
    if(data.end!==end)return closePage();
    offset=data.now-(start+Date.now())/2;
  }catch{closePage()}finally{checking=false}
}
function closePage(){
  if(closed)return;
  closed=true;
  clear();input.value='';
  document.body.textContent='404 Not Found';clearInterval(watch);location.reload();
  clearInterval(timer);
}
async function tick(){
  const now=syncedTime(),left=Math.ceil((end-now)/1000);
  if(now>=end){closePage();return}
  find('#left').textContent='ينتهي الرابط خلال '+Math.floor(left/60)+' د و '+left%60+' ث';
  if(!make||busy)return;
  if(now>=expires){
    const rev=revision;busy=true;copy.disabled=true;
    try{
      const value=await make();
      if(rev!==revision||syncedTime()>=end)return;
      output.textContent=value.code;expires=value.expires_at;copy.disabled=false;copy.textContent='نسخ الرمز';
    }catch{clear();msg.textContent='تعذر التوليد'}finally{busy=false}
  }
  find('progress').value=(expires-now)/1000;
  find('section small').textContent=Math.ceil((expires-now)/1000)+' ث';
}
const timer=setInterval(tick,150),watch=setInterval(check,4000);tick();
form.onreset=clear;
form.onsubmit=async e=>{
  e.preventDefault();clear();
  const rev=revision;
  try{const fn=await localKey(input.value);if(rev===revision){make=fn;tick()}}
  catch{msg.textContent='تحقق من مفتاح الإعداد Base32'}
};
input.oninput=()=>{clear();if(input.value.trim().length>=16)auto=setTimeout(()=>form.requestSubmit(),180)};
copy.onclick=async()=>{if(syncedTime()>=Math.min(end,expires))return;
  try{await navigator.clipboard.writeText(output.textContent);copy.textContent='تم النسخ'}catch{msg.textContent='انسخ الرمز يدويًا'}
};
window.addEventListener('pagehide',()=>{if(closed)return;clear();input.value=''});
window.addEventListener('pageshow',()=>{if(syncedTime()>=end)location.reload();else check()});
document.addEventListener('visibilitychange',()=>{if(document.hidden)setKeyVisible(false);else{check();tick()}});
