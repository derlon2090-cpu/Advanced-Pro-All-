import { generateTotp, normalizeTotpSecret } from './totp.js';
import { encryptPassword, decryptPassword } from './account-credentials.js';

export async function authenticator(req, res, db, owner) {
  res.setHeader('Cache-Control','private, no-store');
  const error = (status,message) => res.status(status).json({message});
  const ok = data => res.status(200).json(data);
  if (!owner) return error(403,'الجلسة غير صالحة');
  const table = 'admin_authenticator_entries';
  const scope = table+'?owner_email=eq.'+encodeURIComponent(owner.toLowerCase());
  try {
    if (req.method==='GET') {
      const result=await db(scope+'&select=id,site,account_label,has_totp,has_imap,updated_at&order=updated_at.desc');
      if (!result.ok) throw Error();
      return ok({entries:await result.json()});
    }
    if (req.method!=='POST') return error(405,'طريقة غير مدعومة');
    const {id,action,site,account,secret='',imap=''}=req.body||{};
    if (!['save','code','reveal','remove'].includes(action) ||
        ((id!==undefined || action!=='save') && (typeof id!=='string'||!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id))))
      return error(400,'طلب غير صالح');
    const row=scope+'&id=eq.'+id;
    const missing=()=>error(404,'السجل غير موجود');
    if (action==='code'||action==='reveal') {
      const field=action==='code'?'secret_enc':'imap_enc';
      const result=await db(row+'&select='+field);
      if (!result.ok) throw Error();
      const [entry]=await result.json();
      if (!entry?.[field]) return missing();
      const value=decryptPassword(entry[field]);
      if (!value) throw Error();
      return ok(action==='code'?generateTotp(value):{imap:value});
    }
    const options={method:'DELETE',headers:{Prefer:'return=representation'}};
    if (action==='save') {
      if (![site,account,secret,imap].every(s=>typeof s==='string') ||
         !site.trim()||!account.trim()||site.length>120||account.length>180||imap.length>512||secret.length>256||
         (!id&&!secret.trim()&&!imap.trim())) return error(400,'أدخل الموقع والحساب ومفتاحًا أو كلمة مرور تطبيق');
      const data={site:site.trim(),account_label:account.trim(),updated_at:new Date().toISOString()};
      if (secret.trim()) {
        let key;
        try { key=normalizeTotpSecret(secret); } catch {}
        if (!key||![0,2,4,5,7].includes(key.length%8)) return error(400,'تحقق من مفتاح Base32');
        data.secret_enc=encryptPassword(key);
      }
      if (imap.trim()) data.imap_enc=encryptPassword(imap.trim());
      if (!id) data.owner_email=owner.toLowerCase();
      options.method=id?'PATCH':'POST';
      options.body=JSON.stringify(data);
    }
    const saved=await db(id?row+'&select=id':table+'?select=id',options);
    if (saved.status===409) return error(409,'الحساب محفوظ لهذا الموقع. استخدم تعديل.');
    if (!saved.ok) throw Error();
    return (await saved.json()).length?ok({ok:true}):missing();
  } catch {
    return error(503,'تعذر الوصول إلى الخزنة المشفّرة');
  }
}
