import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {lookbackSeconds,earlyMailReason,mailDiagnostic,waitHint,signedSeconds} from '../lib/otp-diagnostics.js';
import {proofSummary,evidenceTiming} from '../lib/proof-report.js';
import {publicOtp,sendOtp} from '../lib/otp-gate.js';
import {encryptImapSecret,syncAccountImapIfDue} from '../lib/gmail-imap.js';
import {ImapFlow} from 'imapflow';

const start='2026-12-30T00:01:40.000Z',now='2026-12-30T00:01:42.000Z';
const event={start,now,received:'2026-12-30T00:01:20.000Z',family:'apple',observed:'apple'};
const scope={orderId:'order',accountId:'account',serverNow:now};
const capture=t=>{
  const logs=[];
  for(const level of ['info','warn','error']) t.mock.method(console,level,(...line)=>logs.push(line));
  return logs;
};
test('lookback diagnostics default to 60 seconds and are clamped, including disabled mode',t=>{
  const saved=process.env.PRE_INTENT_LOOKBACK_SECONDS;
  delete process.env.PRE_INTENT_LOOKBACK_SECONDS;
  t.after(()=>{if(saved===undefined)delete process.env.PRE_INTENT_LOOKBACK_SECONDS;else process.env.PRE_INTENT_LOOKBACK_SECONDS=saved});
  assert.equal(lookbackSeconds(),60);
  for(const bad of [null,'','   ','oops','3s',Infinity])assert.equal(lookbackSeconds(bad),60);
  assert.equal(lookbackSeconds('120'),90);assert.equal(lookbackSeconds('-1'),0);
  process.env.PRE_INTENT_LOOKBACK_SECONDS='0';
  assert.equal(earlyMailReason(event),'no_recent_code');
  assert.equal(earlyMailReason({...event,received:start},60),'no_recent_code');
});
test('20 seconds early without contention stays unverified: timing never assigns an unlinked credential',async t=>{
  const logs=capture(t),reason=earlyMailReason(event,60);
  assert.equal(reason,'pre_intent_unverified');
  const hint=await waitHint(async(path,options)=>{
    assert.equal(options,undefined);
    assert.match(path,/^device_access_events\?select=decision&/);
    return Response.json([]);
  },{synced:true,reason},scope);
  assert.equal(hint,'MAIL_FRESH_REQUIRED');
  assert.equal(logs[0][1].reason,reason);
  assert.equal(signedSeconds(start,event.received),-20);
});
test('20 seconds early, another active order in the 120 second interval yields lookback_contention',async t=>{
  const logs=capture(t);
  const hint=await waitHint(async path=>{
    const q=new URLSearchParams(path.split('?')[1]);
    assert.equal(q.get('account_id'),'eq.account');assert.equal(q.get('order_id'),'neq.order');
    assert.equal(q.get('closed_at'),'is.null');
    assert.deepEqual(q.getAll('session_intent_at'),['gte.2026-12-29T23:59:42.000Z','lte.'+now]);
    return Response.json([{decision:'session_intent'}]);
  },{synced:true,reason:earlyMailReason(event,60)},scope);
  assert.equal(hint,'MAIL_FRESH_REQUIRED');
  assert.equal(logs[0][1].reason,'lookback_contention');
});
test('95 seconds early and expired messages are ignored even at maximum lookback',()=>{
  assert.equal(earlyMailReason({...event,received:'2026-12-30T00:00:05Z'},90),'no_recent_code');
  assert.equal(earlyMailReason({...event,now:'2026-12-30T00:06:20Z'},60),'no_recent_code');
  assert.equal(earlyMailReason({...event,received:null},60),'no_recent_code');
});
test('mismatched or unavailable requesting family never authenticates an early message',()=>{
  for(const observed of ['android',null])assert.equal(earlyMailReason({...event,observed},60),'platform_mismatch');
});
test('wait hints distinguish incomplete scans, rejected metadata and a clean empty scan',async t=>{
  const logs=capture(t);
  for(const reason of ['imap_sync_failed','decrypt_failed','heartbeat_failed','partial_scan']){
    assert.equal(await waitHint(null,{synced:reason==='partial_scan'||reason==='heartbeat_failed',reason},scope),'MAIL_SYNC_DELAYED');
  }
  for(const reason of ['device_or_location_missing','otp_regex_miss','otp_code_conflict']) {
    for(const ingested of [0,1]) {
      assert.equal(await waitHint(null,{synced:true,ingested,reason},scope),undefined);
    }
    assert.equal(await waitHint(null,{synced:false,reason},scope),'MAIL_SYNC_DELAYED');
  }
  assert.equal(await waitHint(null,{synced:true,ingested:0},scope),'NO_RECENT_CODE');
  assert.equal(logs[0][1].reason,'no_recent_code');
  assert.equal(await waitHint(null,{synced:false,reason:'throttled'},scope),undefined);
  assert.equal(await waitHint(async()=>{throw Error('private')},{synced:true,reason:'pre_intent_unverified'},scope),'MAIL_FRESH_REQUIRED');
  assert.doesNotMatch(JSON.stringify(logs),/private/);
});
test('logs omit server error content, credentials and identifiers on failures',async t=>{
  const logs=capture(t),key=process.env.IMAP_ENCRYPTION_KEY;
  t.after(()=>{if(key===undefined)delete process.env.IMAP_ENCRYPTION_KEY;else process.env.IMAP_ENCRYPTION_KEY=key});
  process.env.IMAP_ENCRYPTION_KEY='a'.repeat(64);
  const secret='totp_secret imap_app_password_enc secret-value';
  const result=await syncAccountImapIfDue(async()=>{throw Error(secret)},'e2458fd0-815b-4fc6-bd2a-6949d4c0d734');
  assert.equal(result.synced,false);
  assert.equal(mailDiagnostic(secret,secret),'imap_sync_failed');
  assert.doesNotMatch(JSON.stringify(logs),/secret|imap_app_password_enc|e2458fd0/);
});
test('failed decryption never appears as a successful reveal or leaks encrypted values',t=>{
  const logs=capture(t);
  const response={status(code){this.statusCode=code;return this},setHeader(){return this},json(x){return x}};
  const output=sendOtp(response,{status:'approved',sealed:'invalid-secret',reported_device_os:'private'});
  assert.equal(response.statusCode,503);assert.equal(output.status,'unavailable');
  assert.equal(logs[0][1].reason,'decrypt_failed');
  assert.doesNotMatch(JSON.stringify([logs,output]),/private|invalid-secret|sealed|otp_code/);
  assert.equal(publicOtp({status:'revealed'}).status,'revealed');
});
test('poll IMAP reports exact link, decryption and authentication failures without provider text',async t=>{
  const logs=capture(t),old=process.env.IMAP_ENCRYPTION_KEY;
  t.after(()=>old===undefined?delete process.env.IMAP_ENCRYPTION_KEY:process.env.IMAP_ENCRYPTION_KEY=old);
  process.env.IMAP_ENCRYPTION_KEY='c'.repeat(64);
  const account={id:'e2458fd0-815b-4fc6-bd2a-6949d4c0d734',mailbox_alias:'fixture@gmail.com',
    service_type:'crunchyroll',is_active:true};
  const saved=[];
  const db=async(path,options)=>{
    if(path==='rpc/record_otp_imap_sync'){
      saved.push(JSON.parse(options.body));
      return new Response(null,{status:204});
    }
    return Response.json([account]);
  };
  t.mock.method(ImapFlow.prototype,'connect',async()=>{
    throw Object.assign(Error('private 775031'),{authenticationFailed:true});
  });
  for(const method of ['logout','close'])t.mock.method(ImapFlow.prototype,method,async()=>{});
  for(const [value,reason] of [[null,'no_imap_link'],['bad-envelope','decrypt_failed'],
    [encryptImapSecret('secret-value'),'auth_failed']]){
    account.imap_app_password_enc=value;
    const result=await syncAccountImapIfDue(db,account.id,scope);
    assert.equal(result.reason,reason);
    assert.equal(saved.at(-1).p_rejection,reason);
    assert.equal(saved.at(-1).p_status,reason);
    assert.equal(await waitHint(db,result,scope),'MAIL_SYNC_DELAYED');
  }
  assert.doesNotMatch(JSON.stringify([logs,saved]),/775031|fixture|private|secret-value|imap:v1|bad-envelope/);
});
test('proof report separates signed receipt delta from provider confirmation and preserves verdicts',async()=>{
  const data={session_intent_at:'2026-12-30T00:01:40.250100Z',otp_received_at:'2026-12-30T00:01:20.001001Z',
    mail_received_at:'2026-12-30T00:02:00.250100Z',delta_seconds:20,decision_reason:'pre_intent_unverified'};
  assert.deepEqual(evidenceTiming(data),{receipt:-20.249099,confirmation:20});
  for(const verdict of ['CONFLICT','UNVERIFIED']){
    const summary=proofSummary('800',{...data,verdict});
    assert.match(summary,/-20\.249099/);assert.ok(summary.includes(verdict));assert.doesNotMatch(summary,/MATCH/);
  }
  const pdf=await readFile(new URL('../lib/proof-pdf.js',import.meta.url),'utf8');
  assert.match(pdf,/evidenceTiming\(e\)/);assert.match(pdf,/OTP DELTA/);
});
