import { createHash,randomBytes } from 'node:crypto';
import {encryptPassword,decryptPassword} from './account-credentials.js';

const table='admin_generator_links';
const digest=value=>createHash('sha256').update(value).digest('hex');
const url=token=>'https://advpro.app/tools/2fa?ticket='+token;
const fields='id,created_at,expires_at,token_enc';
function describe(row){
  const token=decryptPassword(row.token_enc);
  if(!token)throw Error();
  return {id:row.id,url:url(token),created_at:Date.parse(row.created_at),expires_at:Date.parse(row.expires_at)};
}

export async function manageLinks(body,owner,db,res){
  const {action,minutes,id}=body;
  const scope=table+'?owner_email=eq.'+encodeURIComponent(owner.toLowerCase());
  if(action==='links'){
    const result=await db(scope+'&expires_at=gt.now&select='+fields+'&order=created_at.desc');
    if(!result.ok)throw Error();
    return res.status(200).json({links:(await result.json()).map(describe),server_time:Date.now()});
  }
  if(action==='revoke'){
    if(typeof id!=='string'||!/^([a-f0-9]{8})(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))return res.status(400).json({message:'رابط غير صالح'});
    const result=await db(scope+'&id=eq.'+id,{method:'DELETE'});
    if(!result.ok)throw Error();
    return res.status(200).json({ok:true});
  }
  if(!Number.isInteger(minutes)||minutes<1||minutes>10080)
    return res.status(400).json({message:'حدد مدة من دقيقة إلى 7 أيام'});
  const token=randomBytes(32).toString('base64url');
  const result=await db(table+'?select='+fields,{method:'POST',headers:{Prefer:'return=representation'},
    body:JSON.stringify({owner_email:owner.toLowerCase(),token_digest:digest(token),token_enc:encryptPassword(token),
      expires_at:new Date(Date.now()+minutes*60000).toISOString()})});
  if(!result.ok)throw Error();
  return res.status(200).json(describe((await result.json())[0]));
}

export async function serveGenerator(req,res,db){
  const ticket=req.query?.ticket;
  res.setHeader('Cache-Control','private, no-store');
  res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('X-Robots-Tag','noindex, nofollow');
  const unavailable=()=>res.status(404).send('404 Not Found');
  if(req.method!=='GET'||typeof ticket!=='string'||!/^[\w-]{43}$/.test(ticket))return unavailable();
  let link;
  try{
    const result=await db(table+'?token_digest=eq.'+digest(ticket)+'&select=expires_at&limit=1');
    if(!result.ok)return unavailable();
    [link]=await result.json();
  }catch{return unavailable()}
  const now=Date.now(),end=Date.parse(link?.expires_at);
  if(!(end>now))return unavailable();
  if(req.query.check==='1')return res.status(200).json({now,end});
  res.setHeader('Content-Type','text/html; charset=utf-8');
  return res.status(200).send(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>مولّد 2FA | أدفانسد برو</title>
  <style>*{box-sizing:border-box}body{margin:0;display:grid;place-items:center;min-height:100dvh;background:radial-gradient(ellipse at top,#1b283b,#070d16 74%);font:16px/1.7 system-ui;color:#f6f8fb;padding:16px}main{width:min(100%,510px);background:#17212dd9;border:1px solid #38475b;box-shadow:0 22px 75px #0006;backdrop-filter:blur(20px);border-radius:20px;padding:clamp(16px,5vw,32px)}h1{margin:.5em 0;font-size:1.6em}strong,output{color:#ff943f}p,small{color:#b2c0d1}input,button,section{border:1px solid #445368;border-radius:11px;background:#202c3c;color:inherit;font:inherit;padding:10px 15px}input,progress{width:100%;accent-color:#ff8125}button{cursor:pointer;margin:12px 0 0 6px}button:first-of-type{background:#ff8125;color:#201104;font-weight:bold;border-color:#ff8125}section{margin:18px 0;text-align:center;background:#0d1522aa}output{display:block;letter-spacing:.15em;font:bold 36px monospace}progress{height:6px}#msg{color:#ffb190}</style></head>
  <body data-now="${now}" data-end="${end}"><main><strong>أدفانسد برو</strong><h1>مولّد التحقق بخطوتين</h1><p>ألصق مفتاح إعداد 2FA. يُولّد الرمز داخل جهازك دون إرسال المفتاح أو حفظه.</p>
  <form autocomplete="off"><input required type="password" dir="ltr" maxlength="256" autocomplete="new-password" placeholder="Base32 · SHA1 · 30s" aria-label="مفتاح التحقق"><button>توليد الرمز</button><button type="reset">مسح</button></form><div id="msg" role="alert"></div>
  <section><output dir="ltr">••• •••</output><progress max="30" value="0"></progress><br><small></small> <button disabled>نسخ الرمز</button></section>
  <small id="left"></small></main><script src="/assets/temporary-totp.js"></script></body></html>`);
}
