import {createHash,createHmac} from 'node:crypto';
import {supabaseConfig} from './admin-auth.js';

const host='tfnhetjuteptcopgwtoj.supabase.co';
function connection(orderId,assignmentId){
  const {url,key}=supabaseConfig();
  const secret=process.env.DEVICE_BINDING_SECRET;
  if(!secret||!orderId||!assignmentId||!key||url?.replace(/\/$/,'')!=='https://'+host)return;
  // Never serialize a privileged key, even if the environment is misconfigured.
  if(!/^sb_publishable_[a-zA-Z0-9_-]+$/.test(key)){
    try{
      const claims=JSON.parse(Buffer.from(key.split('.')[1],'base64url'));
      if(claims.role!=='anon'||claims.ref!==host.split('.')[0])return;
    }catch{return}
  }
  const nonce=createHmac('sha256',secret).update(JSON.stringify(['seat-view-v1',orderId,assignmentId])).digest('hex');
  const topic=createHash('sha256').update(nonce).digest('hex');
  return {nonce,topic,key};
}

export function seatUpdates(orderId,assignmentId){
  const config=connection(orderId,assignmentId);
  if(config)return {topic:config.topic,key:config.key};
}

// This signal invalidates a view only. It conveys no permission or customer data.
export async function invalidateSeatView(orderId,assignmentId){
  const config=connection(orderId,assignmentId);
  if(!config)return false;
  const {key,topic,nonce}=config;
  for(let attempt=0;attempt<2;attempt++){
    try{
      const r=await fetch('https://'+host+'/realtime/v1/api/broadcast',{
        method:'POST',headers:{apikey:key,'Content-Type':'application/json'},
        body:JSON.stringify({messages:[{topic,event:'change',payload:{nonce},private:false}]}),
        signal:AbortSignal.timeout(1800),redirect:'error'
      });
      if(r.ok)return true;
      if(r.status<500)break;
    }catch{}
  }
  console.warn('seat_view_notification_failed');
  return false;
}

// Fields needed only by the authenticated read-only view check. Remove them
// from the order before any route (including an error path) can serialize it.
const privateFields=['login_grant_until','login_grant_binding','login_grant_account','otp_last_delivery_at','empty_window_retries'];
export const seatViewFields=','+privateFields.join(',');
export function takeSeatView(order){
  const first=order.primary_login_used===false&&!order.otp_last_delivery_at&&order.empty_window_retries===0;
  const account=Date.parse(order.login_grant_until)>Date.now()&&order.login_grant_binding===order.device_bind_token_hash
    ?order.login_grant_account:null;
  for(const key of privateFields)delete order[key];
  return accountId=>Boolean(accountId&&(first||account===accountId));
}
