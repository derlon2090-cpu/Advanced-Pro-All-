import { manageLinks } from './generator-link.js';
import { createHmac } from 'node:crypto';
import { generateTotp, normalizeTotpSecret } from './totp.js';
import { encryptPassword, decryptPassword } from './account-credentials.js';
import { safeEqualSecret } from './timing-safe.js';
import { takePublicRateLimit } from './shared-rate-limit.js';

function read(payload) {
  const value=decryptPassword(payload);
  if (!value) throw Error();
  return value;
}

function passwordHint(payload) {
  const chars=Array.from(decryptPassword(payload)||'');
  return chars.length>4?chars.slice(-4).join(''):'';
}

export async function authenticator(req,res,db,owner) {
  res.setHeader('Cache-Control','private, no-store');
  const error=(status,message)=>res.status(status).json({message});
  const ok=data=>res.status(200).json(data);
  if (!owner) return error(403,'الجلسة غير صالحة');
  const table='admin_numbered_accounts';
  const scope=table+'?owner_email=eq.'+encodeURIComponent(owner.toLowerCase());
  try {
    if (req.method==='GET') {
      const entries=[];
      let appleReady=true;
      for(let offset=0;;offset+=500){
        const pagePath=extra=>scope+'&select=id,account_no,email_enc,has_totp,password_enc'+extra+'&order=account_no.asc&limit=500&offset='+offset;
        let result=await db(pagePath(appleReady?',has_apple':''));
        if (!result.ok && appleReady && result.status===400) {
          appleReady=false;
          result=await db(pagePath(''));
        }
        if(!result.ok) throw Error();
        const page=await result.json();
        for(const {id,account_no,email_enc,has_totp,password_enc,has_apple} of page)
          entries.push({id,account_no,email:read(email_enc),has_totp,has_apple:has_apple===true,password_hint:passwordHint(password_enc)});
        if(page.length<500)break;
      }
      return ok({entries,appleReady,server_time:Date.now()});
    }
    if(req.method!=='POST')return error(405,'طريقة غير مدعومة');
    const {id,action,site='',email,password='',secret='',imap='',apple_email='',apple_password='',unlock}=req.body||{};
    if(['link','links','revoke'].includes(action))return await manageLinks(req.body,owner,db,res);
    if(!['save','code','unlock','remove'].includes(action)||
       ((id!==undefined||action!=='save')&&(typeof id!=='string'||!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id))))
      return error(400,'طلب غير صالح');
    let row=scope+'&id=eq.'+id;
    const missing=()=>error(404,'الحساب غير موجود');
    if(action==='code'){
      const result=await db(row+'&select=secret_enc');
      if(!result.ok)throw Error();
      const [entry]=await result.json();
      if(!entry?.secret_enc)return missing();
      const timestamp=Date.now();
      return ok({...generateTotp(read(entry.secret_enc),{timestamp}),expires_at:timestamp+30000-timestamp%30000});
    }
    if(id){
      if(typeof unlock!=='string'||!unlock||unlock.length>512)return error(400,'أدخل كلمة مرور الحساب');
      const allowed=await takePublicRateLimit({db,request:req,scope:'admin_vault_unlock',subject:owner+':'+id,limit:8,windowSeconds:60});
      if(allowed!==true)return error(allowed===false?429:503,'تعذر فتح الحساب الآن. حاول بعد دقيقة.');
      const fields=action==='unlock'?'password_enc,site_enc,secret_enc,imap_enc,updated_at':'password_enc,updated_at';
      const opening=action==='unlock';
      let result=await db(row+'&select='+fields+(opening?',apple_email_enc,apple_password_enc':''));
      if (opening && !result.ok && result.status===400) result=await db(row+'&select='+fields);
      if(!result.ok)throw Error();
      const [entry]=await result.json();
      if(!entry)return missing();
      if(!safeEqualSecret(unlock,read(entry.password_enc)))return error(403,'كلمة مرور الحساب غير صحيحة');
      if(action==='unlock')return ok({apple_email:entry.apple_email_enc?read(entry.apple_email_enc):'',apple_password:entry.apple_password_enc?read(entry.apple_password_enc):'',site:entry.site_enc?read(entry.site_enc):'',secret:entry.secret_enc?read(entry.secret_enc):'',imap:entry.imap_enc?read(entry.imap_enc):''});
      row+='&updated_at=eq.'+encodeURIComponent(entry.updated_at);
    }
    const options={method:'DELETE',headers:{Prefer:'return=representation'}};
    if(action==='save'){
      if(![site,email,password,secret,imap].every(s=>typeof s==='string')||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())||email.length>254||site.length>120||
        password.length>512||imap.length>512||secret.length>256||(!id&&(!password.trim()||(!secret.trim()&&!imap.trim()))))
        return error(400,'أدخل البريد وكلمة المرور ومفتاح 2FA أو كلمة مرور تطبيق IMAP');
      if (typeof apple_email!=='string' || typeof apple_password!=='string' ||
          !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(apple_email.trim()) || apple_email.length>254 ||
          !apple_password.trim() || apple_password.length>512)
        return error(400,'أدخل بريد حساب Apple Store المستخدم للتفعيل وكلمة مروره.');
      const data={apple_email_enc:encryptPassword(apple_email.trim()),apple_password_enc:encryptPassword(apple_password),email_enc:encryptPassword(email.trim()),site_enc:site.trim()?encryptPassword(site.trim()):null,
        updated_at:new Date().toISOString()};
      data.lookup_key=createHmac('sha256',process.env.CREDENTIALS_ENCRYPTION_KEY)
        .update(JSON.stringify(['vault',owner.toLowerCase(),email.trim().toLowerCase(),site.trim().toLowerCase()])).digest('hex');
      if(secret.trim()){
        let key;
        try{key=normalizeTotpSecret(secret)}catch{}
        if(!key||![0,2,4,5,7].includes(key.length%8))return error(400,'تحقق من مفتاح Base32');
        data.secret_enc=encryptPassword(key);
      }
      if(password.trim())data.password_enc=encryptPassword(password);
      if(imap.trim())data.imap_enc=encryptPassword(imap.trim());
      if(!id)data.owner_email=owner.toLowerCase();
      options.method=id?'PATCH':'POST';
      options.body=JSON.stringify(data);
    }
    const saved=await db(id?row+'&select=account_no':table+'?select=account_no',options);
    if(action==='save' && saved.status===400) {
      const result=await saved.json().catch(()=>({}));
      if(['PGRST204','42703'].includes(result.code))return error(503,'يلزم تطبيق ترحيل بيانات التفعيل قبل الحفظ.');
    }
    if(saved.status===409)return error(409,'البريد محفوظ لهذا الموقع. افتح الحساب لتعديله.');
    if(!saved.ok)throw Error();
    const [record]=await saved.json();
    return record?ok({ok:true,account_no:record.account_no}):error(409,'تغيّر الحساب. أعد تحميل القائمة.');
  }catch{return error(503,'تعذر الوصول إلى الخزنة المشفّرة')}
}
