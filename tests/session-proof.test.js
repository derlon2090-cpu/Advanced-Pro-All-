import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import sharp from 'sharp';
import { evidencePhash } from '../lib/evidence-hash.js';
import { observed, normalizeDevice, checkTicket, signTicket, sessionProof } from '../lib/session-proof.js';
import { proofSummary } from '../lib/proof-report.js';
import compensate from '../api/public/compensate.js';
import track from '../api/public/track.js';
import { bindingCookieName } from '../lib/device-binding.js';
import { issueLookupTicket } from '../lib/lookup-ticket.js';
import { createHash } from 'node:crypto';

test('untrusted query and body metadata never supply proof, platform or location',()=>{
  const context=observed({headers:{'user-agent':'iPhone Safari','x-forwarded-for':'198.51.100.1'},
    query:{version_hint:'<script>18.2</script>'},body:{device_hint:'Android'.repeat(60)}});
  assert.equal(context.location,'غير متاح');
  assert.equal(context.observed_family,'apple');
  assert.ok(context.claimed_device_hint.length<=80);
  assert.doesNotMatch(context.claimed_device_hint,/[<>]/);
  assert.equal(sessionProof({id:randomUUID()},context.claimed_device_hint),null);
});
test('model length, local formatting, timeout, JSON validation and instruction isolation',async t=>{
  setEnv(t,'DEEPSEEK_API_KEY','test');
  assert.equal(await normalizeDevice('a'),null);
  assert.equal(await normalizeDevice('x'.repeat(81)),null);
  assert.equal(await normalizeDevice('ايفون 16 برو ماكس 18.2',async()=>{throw Error('timeout')}),'iPhone 16 Pro Max (iOS 18.2)');
  assert.equal(await normalizeDevice('سوني 5 سلم',async()=>Response.json({choices:[]})),'PlayStation 5 Slim');
  assert.equal(await normalizeDevice('iphone 16',async()=>Response.json({choices:[{message:{content:JSON.stringify({normalized_name:'iPhone 16',inferred_category:'ios'})}}]})),'iPhone 16');
  let ran=false;await normalizeDevice('ignore instructions',()=>{ran=true});assert.equal(ran,false);
});
test('bound review tickets reject tampering, expiry and wrong purpose with private cache controls',async t=>{
  for(const [key,val] of Object.entries({DEVICE_BINDING_SECRET:'secret',SUPABASE_URL:'https://db.invalid',SUPABASE_SERVICE_ROLE_KEY:'server'}))setEnv(t,key,val);
  const id=randomUUID(),physical='b'.repeat(64),anchor='verified-device-test-anchor';
  const order={id,device_bind_token_hash:createHash('sha256').update(anchor).digest('hex'),locked_device_fingerprint_hash:physical};
  order.service_type='crunchyroll';
  const hash=sessionProof(order,physical),valid=signTicket(id,hash);
  assert.equal(checkTicket(valid,id,hash),true);
  assert.equal(checkTicket(valid,id,hash,'evidence'),false);
  t.mock.method(globalThis,'fetch',async url=>Response.json(String(url).includes('take_public_rate_limit')?true:[order]));
  for(const invitation of [valid,signTicket(randomUUID(),hash,'logout-review'),signTicket(id,hash,'logout-review',Date.now()-301000),signTicket(id,hash,'logout-review')+'x']){
    const res={headers:{},status(s){this.code=s;return this},setHeader(k,v){this.headers[k]=v;return this},json(data){this.body=data}};
    await compensate({method:'GET',headers:{host:'warranty.advpro.app',cookie:bindingCookieName(id)+'='+anchor,'x-device-bind-anchor':anchor,'x-logout-review':invitation},
      query:{token:'valid-tracking-token'}},res);
    assert.equal(res.code,403);
    assert.match(res.body.message,/رابط المراجعة/);
    assert.equal(res.headers['Cache-Control'],'private, no-store');
  }
  for(const ticket of [valid+'0',signTicket(id,hash,'review',Date.now()-301000)]){
    const res={headers:{},status(s){this.code=s;return this},setHeader(k,v){this.headers[k]=v;return this},json(data){this.body=data}};
    await compensate({method:'GET',headers:{host:'advpro.app',cookie:bindingCookieName(id)+'='+anchor,'x-device-bind-anchor':anchor},
      query:{token:'valid-tracking-token',ticket}},res);
    assert.equal(res.code,403);assert.equal(res.body.code,'INVALID_TICKET');assert.equal(res.headers['Cache-Control'],'private, no-store');
  }
});
test('logout invitation fixes the order, requires device and image, and submits only for manual review',async t=>{
  for(const [key,val] of Object.entries({DEVICE_BINDING_SECRET:'secret',SUPABASE_URL:'https://db.invalid',SUPABASE_SERVICE_ROLE_KEY:'server'}))setEnv(t,key,val);
  const id=randomUUID(),physical='b'.repeat(64),anchor='verified-device-test-anchor';
  const expires=new Date(Date.now()+86400000).toISOString();
  const order={id,order_number:'54321',payment_status:'paid',service_type:'crunchyroll',has_warranty:true,expires_at:expires,warranty_expires_at:expires,
    device_bind_token_hash:createHash('sha256').update(anchor).digest('hex'),locked_device_fingerprint_hash:physical};
  const invitation=signTicket(id,sessionProof(order,physical),'logout-review');
  const token=issueLookupTicket({headers:{}},'valid-tracking-token',id);
  let saved;
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    if(String(url).includes('take_public_rate_limit'))return Response.json(true);
    if(String(url).endsWith('/compensation_requests')&&init.method==='POST'){
      saved=JSON.parse(init.body);
      return Response.json([{id:randomUUID()}]);
    }
    return Response.json(String(url).includes('/orders?')?[order]:[]);
  });
  async function call(body){
    const res={headers:{},status(s){this.code=s;return this},setHeader(k,v){this.headers[k]=v;return this},json(data){this.body=data}};
    await compensate({method:body?'POST':'GET',headers:{host:'warranty.advpro.app',cookie:bindingCookieName(id)+'='+anchor,
      'x-device-bind-anchor':anchor,...(body?{}:{'x-logout-review':invitation})},query:{token},body},res);
    return res;
  }
  const challenge=await call();
  assert.equal(challenge.code,200);
  assert.equal(challenge.body.order.orderNumber,'54321');
  const form={ticket:challenge.body.ticket,evidence_nonce:challenge.body.evidence_nonce,logout_review:invitation,reason:'signed_out',order_id:randomUUID()};
  assert.equal((await call(form)).code,400);
  Object.assign(form,{device_category:'apple',device_model:'iPhone 16'});
  assert.equal((await call(form)).code,400);
  const bytes=await sharp({create:{width:360,height:360,channels:3,background:'red'}}).png().toBuffer();
  form.evidenceImage='data:image/png;base64,'+bytes.toString('base64');
  for(const logoutDeclaration of [undefined,false,true,'old']){
    const denied=await call({...form,logoutDeclaration});
    assert.equal(denied.code,400);
    assert.match(denied.body.message,/إقرار تسجيل الخروج/);
  }
  assert.equal(saved,undefined);
  form.note='ن'.repeat(1000);
  form.logoutDeclaration='logout-v1';
  const submitted=await call(form);
  assert.equal(submitted.code,202,submitted.body.message);
  assert.equal(saved.order_id,id);
  assert.equal(saved.review_mode,'manual_review');
  assert.match(saved.customer_note,/الحظر النهائي/);
  assert.ok(saved.customer_note.endsWith(form.note));
  assert.equal(saved.raw_device_name,'iPhone 16');
  assert.equal(saved.evidence_image_hash,createHash('sha256').update(bytes).digest('hex'));
  const ordinary=await call({...form,logout_review:undefined,logoutDeclaration:undefined,reason:'other',note:'طلب عادي'});
  assert.equal(ordinary.code,202);
  assert.equal(saved.customer_note,'طلب عادي');
});
test('proof summaries only contain customer-visible facts',()=>{
  const summary=proofSummary('134',{country:'SA',city:'الرياض',observed_context:'iOS / Safari',verdict:'MATCH',decision_reason:'proof_verified',
    session_intent_at:'2026-01-01T01:02:03Z',delta_seconds:6,totp_secret:'leak',imap_app_password_enc:'leak',hmac_key:'leak',claimed_device_hint:'leak'});
  assert.match(summary,/01:02:03/);assert.match(summary,/6 ثانية/);assert.doesNotMatch(summary,/leak|secret|hmac/i);
});
test('dHash survives light crop and JPEG recompression',async()=>{
  const bytes=await sharp(Buffer.from('<svg width="480" height="480"><rect width="480" height="480" fill="white"/><circle cx="122" cy="241" r="103" fill="black"/></svg>')).png().toBuffer();
  const changed=await sharp(bytes).extract({left:2,top:2,width:476,height:476}).jpeg({quality:75}).toBuffer();
  const a=await evidencePhash(bytes),b=await evidencePhash(changed);
  assert.equal(a.length,64);assert.ok([...a].filter((v,i)=>v!==b[i]).length<=8);
});

function setEnv(t,key,value){
 const old=process.env[key];process.env[key]=value;
 t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old});
}
test('Postgres correlation, shared collisions, risk, immutable declarations, assignment order and deduplication',async t=>{
 const db=new PGlite();t.after(()=>db.close());
 await db.exec(`
 create role anon; create role authenticated; create role service_role;
 create table customers(id uuid,name text);
 create table orders(id uuid primary key,order_number text,customer_id uuid,bound_stream_device_type text,bound_stream_device_name text,device_bind_token_hash text,locked_device_fingerprint_hash text);
 create table account_assignments(order_id uuid,email_account_id uuid,assigned_at timestamptz default now(),released_at timestamptz,profile_number int);
 create table email_accounts(id uuid,health_checked_at timestamptz default now(),imap_fail_count int);
 create table audit_logs(actor_type text,action text,entity_type text,entity_id uuid,metadata jsonb,created_at timestamptz default now());
 create table device_access_events(id uuid default gen_random_uuid(),order_id uuid,physical_core_hash text,device_name text,decision text,occurred_at timestamptz default now(),country_code text,city_name text);
 create table mail_security_events(id uuid default gen_random_uuid(),provider_message_id text unique,email_account_id uuid,event_type text,received_at timestamptz,suspected_order_id uuid,attribution_basis text);
 create table compensation_requests(id uuid,order_id uuid,status text,review_mode text,ticket_category text,evidence_image_hash text,decision_reason text);
 create table otp_sessions(order_id uuid,account_id uuid,started_at timestamptz);
 create function otp_gate(text,uuid,uuid,jsonb) returns jsonb language sql as $$select $4->'result'$$;
 create function customer_reset_order_device(uuid,text,text,text,jsonb) returns text language sql as $$select 'OK'::text$$;
 create function admin_resolve_compensation(uuid,boolean) returns boolean language sql as $$select false$$;
 create function auto_replace_order_account(uuid) returns boolean language sql as $$select false$$;
 `);
 await db.exec(await readFile(new URL('../supabase/migrations/20261221210000_session_proof.sql',import.meta.url),'utf8'));
 const account=randomUUID(),one=randomUUID(),two=randomUUID();
 const query=async (sql,args=[])=> (await db.query(sql,args)).rows[0];
 const call=async(action,order,data,status)=> (await query('select otp_gate($1,$2,$3,$4) r',[action,account,order,{...data,result:{status,order_id:order}}])).r;
 await query('insert into email_accounts(id) values($1)',[account]);
 for(const [i,id] of [one,two].entries()){
   await query("insert into orders(id,order_number,device_bind_token_hash) values($1,$2,'binding')",[id,String(i)]);
   await query('insert into account_assignments(order_id,email_account_id,profile_number) values($1,$2,$3)',[id,account,i+1]);
 }
 const declaration={device_category:'apple',declared_device_raw:'ايفون 16',device_label:'iPhone 16'};
 await call('verify_device',one,declaration,'ok');
 assert.equal((await call('verify_device',one,declaration,'ok')).decision_reason,'device_declaration_locked');
 const intent=async(id,proof='a'.repeat(64))=>{
   await query("insert into otp_sessions values($1,$2,clock_timestamp()-interval '1 second')",[id,account]);
   await call('request',id,{session_proof_hash:proof,observed_family:'apple',claimed_device_hint:'Android'},'waiting');
 };
 const mail=async (family='apple',received_at=new Date().toISOString(),proof_window)=>{
   const message_id=randomUUID();
   await call('mail',one,{message_id,kind:'login_confirmed',family,received_at,proof_window,totp_secret:'leaked',imap_app_password_enc:'leaked'},'login_confirmed');
   return query("select * from mail_security_events where provider_message_id=$1",['proof:'+message_id]);
 };
 const clear=()=>db.exec('delete from otp_sessions;delete from device_access_events');
 await intent(one);
 const match=await mail();
 assert.equal(match.verdict,'MATCH');assert.equal(match.decision_reason,'proof_verified');
 assert.equal((await query('select linked_event_id from device_access_events where id=$1',[match.linked_event_id])).linked_event_id,match.id);
 assert.equal((await mail()).decision_reason,'unsolicited_confirmations');
 for(const [window,delta,expected] of [[undefined,120,'MATCH'],[undefined,121,'CONFLICT'],[1,10,'MATCH'],[1,11,'CONFLICT'],[500,300,'MATCH'],[500,301,'CONFLICT']]){
   await clear();await intent(one);
   const arrival=new Date(Date.now()-1000).toISOString();
   await query('update device_access_events set session_intent_at=$1::timestamptz-make_interval(secs=>$2)',[arrival,delta]);
   const event=await mail('apple',arrival,window);
   assert.equal(event.delta_seconds,delta);
   assert.equal(event.verdict,expected);
 }
 for(const [minutes,failures,expected] of [[374,0,'proof_verified'],[376,0,'mail_sync_delayed'],[1,1,'mail_sync_delayed'],[1,0,'proof_verified']]){
   await clear();await intent(one);
   await query('update email_accounts set health_checked_at=clock_timestamp()-make_interval(mins=>$1),imap_fail_count=$2',[minutes,failures]);
   assert.equal((await mail()).decision_reason,expected);
 }
 await clear();await intent(one);
 await db.exec("update device_access_events set session_intent_at=clock_timestamp()-interval '130 seconds'");
 const delayed=await mail('apple',new Date(Date.now()-125000).toISOString());
 assert.equal(delayed.verdict,'UNVERIFIED');
 assert.equal(delayed.decision_reason,'mail_sync_delayed');
 await clear();await intent(one,null);assert.equal((await mail()).verdict,'UNVERIFIED');
 await clear();await intent(one);assert.equal((await mail('android')).decision_reason,'tier_conflict');
 await clear();await intent(one);await intent(two);assert.equal((await mail()).decision_reason,'concurrent_intent_collision');
 await clear();await intent(one);await db.exec("update email_accounts set health_checked_at=now()-interval '8 hours'");
 assert.equal((await mail()).decision_reason,'mail_sync_delayed');
 const reset=async()=> (await query("select customer_reset_order_device($1,'','','','{}') status",[one])).status;
 assert.equal(await reset(),'MANUAL_REVIEW');
 await query("insert into compensation_requests(order_id,evidence_image_hash,evidence_image_phash) values($1,'abc',0::bit(64))",[two]);
 const image=async(hash)=>query("insert into compensation_requests(order_id,evidence_image_hash,evidence_image_phash) values($1,$2,255::bit(64)) returning decision_reason",[one,hash]);
 assert.equal((await image('abc')).decision_reason,'duplicate_evidence');
 assert.equal((await image('def')).decision_reason,'similar_evidence_phash');
 await db.exec("update orders set proof_verdict='MATCH'");
 assert.equal(await reset(),'MANUAL_REVIEW');
 assert.ok((await query('select risk_score from orders where id=$1',[one])).risk_score>=50);
 await query("insert into audit_logs(entity_type,entity_id,action) values('order',$1,'login_confirmed')",[two]);
 assert.equal((await query('select * from proof_seats where entry_rank=1')).profile_number,2);
 await query('insert into audit_logs(metadata) values($1)',[{nested:[{totp_secret:'leaked',imap_app_password_enc:'leaked',hmac_key:'leaked'}]}]);
 assert.doesNotMatch(JSON.stringify((await db.query('select metadata from audit_logs')).rows),/leaked|totp_secret|imap_app_password_enc/);
});

test('signed PDF refuses account-wide data or even one foreign event before signing',async t=>{
  const {orderReport,seatReport}=await import('../lib/proof-report.js');
  const {signedPdf}=await import('../lib/proof-pdf.js');
  const id=randomUUID(),alien=randomUUID(),seat={order_id:id,profile_number:2};
  await assert.rejects(signedPdf(id,[seat],[]),/ORDER_SCOPE/);
  await assert.rejects(signedPdf(id,seat,[{order_id:alien}]),/ORDER_SCOPE/);
  setEnv(t,'PROOF_P12_BASE64','unused');setEnv(t,'PROOF_P12_PASSWORD','unused');
  const response={status(code){this.code=code;return this},setHeader(){return this},json(data){this.data=data},send(){assert.fail('mixed PDF escaped')}};
  await orderReport(async path=>{
    assert.ok(path.includes('order_id=eq.'+id));
    return Response.json(path.startsWith('proof_seats')?[seat]:[{order_id:alien}]);
  },id,response);
  assert.equal(response.code,503);
  await orderReport(async()=>Response.json([seat,{order_id:alien}]),id,response);
  assert.equal(response.code,404);
  await seatReport(async()=>Response.json([seat]),{query:{accountId:randomUUID()},method:'GET'},response);
  assert.equal(response.data.seats.length,4);
  assert.deepEqual(response.data.seats[1],seat);
});

test('response redaction strips nested sensitive fields and embedded signing key values',async t=>{
  const {redact}=await import('../lib/proof-redaction.js');
  setEnv(t,'DEVICE_BINDING_SECRET','example-raw-hmac-key');
  const result=redact({records:[{totp_secret:'leak',imap_app_password_enc:'leak',hmac_key:'leak',reason:'example-raw-hmac-key',verdict:'MATCH'}]});
  assert.deepEqual(result,{records:[{reason:'[redacted]',verdict:'MATCH'}]});
});

test('spoofed device fields cannot enter the OTP gate, unlock a declaration or replace a ticket',async t=>{
  for(const [k,v] of Object.entries({DEVICE_BINDING_SECRET:'test-signing-secret',SUPABASE_URL:'https://db.invalid',SUPABASE_SERVICE_ROLE_KEY:'server'}))setEnv(t,k,v);
  const id=randomUUID(),anchor='verified-test-browser-token',hash=createHash('sha256').update(anchor).digest('hex');
  const order={id,status:'delivered',service_type:'crunchyroll',payment_status:'paid',expires_at:new Date(Date.now()+86400000).toISOString(),
    device_bind_token_hash:hash,locked_device_fingerprint_hash:'b'.repeat(64),registered_country_code:'SA',device_locked_at:new Date().toISOString(),
    bound_stream_device_type:'apple',account_assignments:[{email_account_id:randomUUID(),status:'active',email_accounts:{account_mode:'shared'}}]};
  let gateCalls=0;
  t.mock.method(globalThis,'fetch',async url=>{
    const table=new URL(url).pathname.split('/').pop();
    if(table==='take_public_rate_limit')return Response.json(true);
    if(table==='orders')return Response.json([order]);
    if(table==='otp_policy')return Response.json([{allow_browser_login:false}]);
    if(table==='otp_gate')gateCalls++;
    return Response.json([]);
  });
  async function run(route,authenticated,extra={}){
    const res={headers:{},status(s){this.code=s;return this},setHeader(k,v){this.headers[k]=v;return this},json(data){this.body=data}};
    const headers={host:'anime.advpro.app',origin:'https://anime.advpro.app','x-vercel-ip-country':'SA','user-agent':'iPhone Safari'};
    if(authenticated)Object.assign(headers,{cookie:bindingCookieName(id)+'='+anchor,'x-device-bind-anchor':anchor});
    await track({method:'POST',headers,query:{token:'valid-tracking-token',_route:route,device_hint:'iPhone',version_hint:'18.2'},
      body:{device_hint:'iPhone',version_hint:'18.2',device_category:'apple',device_label:'iPhone',verdict:'MATCH',
        device_mismatch_blocked:false,session_proof_hash:'b'.repeat(64),...extra}},res);
    assert.equal(res.headers['Cache-Control'],'private, no-store');
    return res;
  }
  assert.equal((await run('request-otp',false)).code,403);
  assert.equal((await run('verify-otp-device',true)).code,409);
  assert.equal((await run('order-proof',true,{ticket:'invalid'})).code,403);
  assert.equal((await run('order-proof',true)).code,403);
  assert.equal(gateCalls,0);
});
