// Diagnostics are not an authorization or message assignment mechanism.
// No OTP, sender, recipient, device name, account ID or provider error text is logged.
const reasons = new Set([
  'imap_sync_failed','decrypt_failed','no_recent_code','lookback_contention',
  'pre_intent_unverified','platform_mismatch','heartbeat_failed','partial_scan',
  'auth_failed','missing_key','not_configured','ineligible_account','lookup_failed','lock_failed',
  'connection_failed','connection_closed','timeout','imap_rejected','imap_response_too_large',
  'imap_not_configured','imap_host_blocked','imap_invalid_chars','imap_folder_unavailable',
  'imap_search_failed','imap_fetch_failed','imap_connect_failed','imap_message_invalid',
  'imap_total_timeout','imap_state_write_failed','gate_unavailable','device_or_location_missing','otp_regex_miss'
]);
export function safeImapReason(value) {
  return reasons.has(value)?value:'imap_sync_failed';
}

export function mailDiagnostic(reason,detail) {
  const safe=safeImapReason(reason);
  const event={reason:safe};
  if(reasons.has(detail)) event.detail=detail;
  if(safe==='no_recent_code') console.info('otp_diagnostic',event);
  else console.warn('otp_diagnostic',event);
  return safe;
}

export function lookbackSeconds(value=process.env.PRE_INTENT_LOOKBACK_SECONDS){
  if(typeof value!=='number'&&(typeof value!=='string'||!value.trim()||!/^[-+]?\d+(?:\.\d+)?$/.test(value.trim())))return 60;
  const n=Number(value);
  return Number.isFinite(n)?Math.max(0,Math.min(90,Math.trunc(n))):60;
}

// Only a denial already returned by the gate can reach this classification.
// Never convert an unlinked event into an order, an audit match or a credential.
export function earlyMailReason({start,received,now,observed,family,contention=false},seconds=lookbackSeconds()){
  const delta=Date.parse(received)-Date.parse(start);
  const age=Date.parse(now)-Date.parse(received);
  if(!Number.isFinite(delta)||!Number.isFinite(age)||age<0||age>=300000||
     delta>=0||delta < -1000*lookbackSeconds(seconds))return 'no_recent_code';
  if(contention)return 'lookback_contention';
  if(family&&(!observed||observed!==family))return 'platform_mismatch';
  return 'pre_intent_unverified';
}

export async function waitHint(db,sync,{accountId,orderId,serverNow}){
  if(['throttled','concurrent_skip'].includes(sync.reason))return;
  // A discarded message has no verified order. Keep its reason in the server log only.
  if(sync.synced&&['device_or_location_missing','otp_regex_miss'].includes(sync.reason))return;
  if(!sync.synced||sync.reason==='heartbeat_failed'||sync.reason==='partial_scan')return 'MAIL_SYNC_DELAYED';
  if(['pre_intent_unverified','platform_mismatch'].includes(sync.reason)){
    // Only ask for existence. Never fetch another seat's identifiers or messages.
    const now=Date.parse(serverNow);
    if(!Number.isFinite(now))return 'MAIL_FRESH_REQUIRED';
    const query=new URLSearchParams({select:'decision',account_id:'eq.'+accountId,order_id:'neq.'+orderId,
      decision:'in.(session_intent,busy_intent)',closed_at:'is.null',limit:'1'});
    query.append('session_intent_at','gte.'+new Date(now-120000).toISOString());
    query.append('session_intent_at','lte.'+new Date(now).toISOString());
    try{
      const response=await db('device_access_events?'+query);
      if(!response.ok)throw Error();
      const results=await response.json();
      if(!Array.isArray(results))throw Error();
      mailDiagnostic(results.length?'lookback_contention':sync.reason);
    }catch{mailDiagnostic('lookup_failed')}
    // Use the same user-facing message irrespective of other seats.
    return 'MAIL_FRESH_REQUIRED';
  }
  if(!sync.ingested){
    mailDiagnostic('no_recent_code');
    return 'NO_RECENT_CODE';
  }
}

// Report recorded event times without changing their attribution or verdict.
export function signedSeconds(start,end){
  if(!start||!end)return null;
  const ms=Date.parse(end)-Date.parse(start);
  if(!Number.isFinite(ms))return null;
  const subms=value=>Number(String(value).match(/\.(\d+)(?:Z|[+-]\d\d:?\d\d)$/i)?.[1].padEnd(6,'0').slice(3,6)||0);
  return (ms*1000+subms(end)-subms(start))/1000000;
}
