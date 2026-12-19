import { createHmac } from 'node:crypto';
import { getSallaAccessToken } from './salla-oauth.js';
import { orderRevision } from './salla-poll.js';
import { trustedClientIp } from './shared-rate-limit.js';
import { signedDevice } from './device-binding.js';
import { readReferral, referralCookie, refPattern } from './ref-cookie.js';
import { reviewTags } from './review-tags.js';

export function reviewInput(body) {
  const rating=body?.rating, comment=String(body?.comment ?? '').trim();
  if (!Number.isInteger(rating) || rating<1 || rating>5 || comment.length>240 || /[<>]/.test(comment)) return null;
  const allowed=reviewTags(rating);
  const tags=allowed.filter(t=>Array.isArray(body.tags) && body.tags.includes(t));
  const normalized=comment.normalize('NFKC').replace(/[\u200b-\u200f\u0640\u064b-\u065f]/g,'');
  const blocked=['كلب','حمار','حقير','قذر','زق',...(process.env.REVIEW_BLOCKED_WORDS||'').split(',').map(w=>w.trim()).filter(Boolean)];
  const privateText=/(?:https?:|www\.|[\p{L}\d-]+\s*[.。]\s*\p{L}{2,}|(?:\p{Nd}[\s()+.-]*){7,})/iu.test(normalized)
    || blocked.some(w=>normalized.toLowerCase().includes(w.toLowerCase()));
  return {p_rating:rating,p_comment:comment||null,p_tags:tags,p_public:rating>=4 && !privateText};
}

export function sallaFacts(row,id) {
  if (!row || String(row.id)!==String(id)) return null;
  const slug=value=>String(value?.slug || value?.value || value || '').toLowerCase();
  const status=slug(row.status), payment=slug(row.payment_status)||slug(row.payment?.status);
  const total=row.amounts?.total ?? row.total;
  const currency=total?.currency || row.currency;
  const amount=Number(total?.amount ?? total);
  if (currency!=='SAR' || !Number.isFinite(amount)) return null;
  return { id:String(id), created:orderRevision(row,0).created_at, amount,
    orders: Number(row.customer?.orders_count ?? row.customer?.total_orders) || null,
    paid:['paid','completed'].includes(payment || status),
    fulfilled:['completed','delivered','تم التنفيذ'].includes(status),
    revoked:[status,payment].some(v=>['cancelled','canceled','refunded'].includes(v)) };
}

async function fetchFacts(id) {
  if (!/^\d{1,30}$/.test(id)) return null;
  const token=await getSallaAccessToken();
  if (!token) return null;
  const r=await fetch('https://api.salla.dev/admin/v2/orders/'+id,{
    headers:{authorization:'Bearer '+token,accept:'application/json'},signal:AbortSignal.timeout(2800)
  });
  if (!r.ok) return null;
  const {data}=await r.json();
  return sallaFacts(data?.order || data,id);
}

export async function engagement(db,req,res,order,{manual=false,unlock=false}={}) {
  const secret=process.env.DEVICE_BINDING_SECRET;
  if (!secret || !order.device_bind_token_hash) return null;
  const cookie=await readReferral(req.headers.cookie,secret);
  const code=manual ? String(req.body?.code||'').trim().toUpperCase() : cookie?.code;
  if (manual && (cookie || !refPattern.test(code))) return null;
  const hash=(purpose,value)=>value ? createHmac('sha256',secret).update(purpose+':'+value).digest('hex') : null;
  const set=res.getHeader?.('Set-Cookie');
  const device=signedDevice({headers:{cookie:[set].flat().join('; ')}}) || signedDevice(req);
  const recent=Date.parse(order.created_at)>Date.now()-86400000;
  const facts=code || recent || unlock ? await fetchFacts(order.salla_order_id).catch(()=>null) : null;
  const min=Number(process.env.MIN_REFERRAL_ORDER_AMOUNT);
  const r=await db('rpc/order_engagement',{method:'POST',body:JSON.stringify({
    p_order:order.id,p_binding:order.device_bind_token_hash,p_device:hash('ref-device',device),
    p_ip:hash('ref-ip',trustedClientIp(req)),p_code:code||null,p_manual:manual,
    p_click:cookie ? new Date(cookie.clicked).toISOString() : null,p_salla:facts,
    p_min:Number.isFinite(min)&&min>0 ? min : 15
  })});
  if (!r.ok) return null;
  const data=await r.json();
  if (cookie && ['qualified','awaiting_vault_unlock','awaiting_payment','duplicate_order'].includes(data?.reason)) {
    res.setHeader('Set-Cookie',[...(set?[set].flat():[]),referralCookie('')]);
  }
  return data;
}
