import { randomBytes, randomUUID } from 'node:crypto';
import { waitUntil } from '@vercel/functions';
import { signedOrderBinding } from './device-binding.js';
import { autoRefreshSallaToken, getSallaAccessToken } from './salla-oauth.js';
import { sendOperationalEmail, htmlEscape } from './operational-email.js';

const alphabet='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode=()=> 'ADV10-'+Array.from(randomBytes(5),b=>alphabet[b%32]).join('');
const endpoint='https://api.salla.dev/admin/v2/coupons';
const day=86400000;
const date=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Riyadh',year:'numeric',month:'2-digit',day:'2-digit'});
export function invitePayload(code,now=Date.now()){
  return {code,type:'percentage',amount:10,usage_limit:1,usage_limit_per_user:1,
    free_shipping:false,start_date:date.format(now),expiry_date:date.format(now+3*day),
    exclude_sale_products:false,applied_in:'all',status:'active',is_apply_with_offer:false};
}

const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const failed='تعذّر إصدار الكود الآن. استحقاقك محفوظ، أعد المحاولة أو تواصل مع الدعم.';
const denied='المطالبة متاحة من جهاز الطلب الموثّق بعد اكتمال خمس دعوات.';
const log=(step,status)=>console.error(JSON.stringify({step:'invite_'+step,status}));
const error=status=>Object.assign(new Error('Coupon service unavailable'),{status});

async function createCoupon(lock,rpc,{fetcher,access,refresh}){
  let token=await access(),refreshed=false;
  const call=async (url,body)=>{
    if(!token) throw error(401);
    const send=()=>fetcher(url,{method:body?'POST':'GET',body:body && JSON.stringify(body),
      headers:{authorization:'Bearer '+token,accept:'application/json','content-type':'application/json'},
      signal:AbortSignal.timeout(5500),cache:'no-store'});
    let response=await send();
    if(response.status===401 && !refreshed){
      refreshed=true;
      token=await refresh({force:true});
      if(!token) throw error(401);
      response=await send();
    }
    const json=await response.json().catch(()=>null);
    return {ok:response.ok,status:response.status,json};
  };
  let code=lock.reserved;
  const lookup=async()=>{
    const {ok,status,json}=await call(endpoint+'?keyword='+encodeURIComponent(code));
    if(!ok || !Array.isArray(json?.data)) throw error(status);
    const found=json.data.find(row=>String(row.code).toUpperCase()===code);
    if(found && (!found.id || (found.type && found.type!=='percentage') ||
      (found.amount!=null && Number(found.amount?.amount ?? found.amount)!==10) ||
      (found.usage_limit!=null && Number(found.usage_limit)!==1))) throw error('unexpected_coupon');
    return found;
  };
  if(lock.retry){
    const existing=await lookup();
    if(existing) return rpc('finish',code,String(existing.id));
    if(!(await rpc('rotate',code))?.reserved) throw error('claim_changed');
  }
  for(let attempt=0;attempt<=3;attempt++){
    const {ok,status,json}=await call(endpoint,invitePayload(code));
    if(ok && json?.data?.id && (!json.data.code || String(json.data.code).toUpperCase()===code))
      return rpc('finish',code,String(json.data.id));
    const conflict=status===422 && (json?.error?.fields?.code || json?.errors?.code || json?.error?.fields?.coupon_code ||
      /duplicate|already (?:used|exists|taken)|مستخدم|موجود|مكرر/i.test(json?.error?.message || json?.message || ''));
    if(!conflict) throw error(status);
    // An ambiguous earlier write may have become visible after the first lookup.
    if(lock.retry && attempt===0){
      const existing=await lookup();
      if(existing) return rpc('finish',code,String(existing.id));
      throw error('unconfirmed');
    }
    // Never keep a confirmed foreign code as the recovery candidate.
    const next=await rpc('rotate',newCode());
    if(attempt===3) throw error(status);
    if(!next?.reserved) throw error('claim_changed');
    code=next.reserved;
  }
}

export async function claimReward(db,request,response,order,{
  fetcher=fetch,access=getSallaAccessToken,refresh=autoRefreshSallaToken,send=sendOperationalEmail,defer=waitUntil
}={}){
  response.setHeader('Cache-Control','private, no-store');
  const binding=signedOrderBinding(request,order.id);
  if(!binding || binding!==order.device_bind_token_hash) return response.status(403).json({message:denied});
  const claim=randomUUID();
  const rpc=async(action,code=null,external=null)=>{
    const result=await db('rpc/claim_invite',{method:'POST',body:JSON.stringify({
      p_order:order.id,p_binding:binding,p_action:action,p_claim:claim,p_code:code,p_external:external
    })});
    if(!result.ok) throw error('db_'+result.status);
    return result.json();
  };
  try {
    const statusOnly=request.body?.action==='reward_status';
    let result=statusOnly ? await rpc('status') : await rpc('reserve',newCode());
    if(!result) return response.status(403).json({message:denied});
    if(statusOnly)return response.status(200).json({rewardStatus:result.rewardStatus});
    if(result.reserved) {
      result=await createCoupon(result,rpc,{fetcher,access,refresh});
    } else if(result.rewardStatus==='claiming'){
      // Followers read only. They cannot change the owner's lease or issue a second coupon.
      for(let i=0;i<24 && result?.rewardStatus==='claiming';i++){
        await sleep(Math.min(150+i*100,1000));
        result=await rpc('status');
      }
    }
    if(!result?.coupon) throw error('pending');
    if(result.created && order.reminder_email && result.rewardStatus==='issued'){
      const end=new Date(result.coupon_expires_at).toLocaleString('ar-SA-u-ca-gregory',{timeZone:'Asia/Riyadh'});
      const text='كود خصمك 10% من أدفانسد برو هو '+result.coupon+'، صالح لمرة واحدة حتى '+end+' بتوقيت الرياض.';
      defer(Promise.resolve().then(()=>send({to:order.reminder_email,subject:'كود خصمك من أدفانسد برو',
        text,html:'<p dir="rtl">'+htmlEscape(text)+'</p>'})).catch(()=>log('email','delivery_failed')));
    }
    return response.status(200).json({coupon:result.coupon,coupon_code:result.coupon,rewardStatus:result.rewardStatus,
      coupon_expires_at:result.coupon_expires_at,serverNow:result.serverNow});
  } catch(e){
    log('claim',e.status || e.name);
    await rpc('fail').catch(()=>log('release','failed'));
    return response.status(503).json({message:failed});
  }
}

export async function recordRewardUse(db,order){
  const discounts=Array.isArray(order.amounts?.discounts) ? order.amounts.discounts : [];
  const codes=new Set([order.coupon?.code,order.coupon_code,order.coupon,...discounts.flatMap(d=>[d.code,d.coupon_code,d.title])]
    .map(value=>String(value||'').trim().toUpperCase()).filter(code=>/^ADV10-[A-HJ-NP-Z2-9]{5}$/.test(code)));
  for(const code of codes){
    const saved=await db('order_invite_rewards?pending_coupon_code=eq.'+code+'&used_at=is.null',{
      method:'PATCH',body:JSON.stringify({used_at:new Date().toISOString()})
    });
    if(!saved.ok) throw error('webhook_'+saved.status);
  }
}
