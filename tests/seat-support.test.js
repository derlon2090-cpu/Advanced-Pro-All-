import {publicOtp} from '../lib/otp-gate.js';
import {runInNewContext} from 'node:vm';
import test from 'node:test';
import sharp from 'sharp';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {supportUrl,seatSupport,grantSeatLogin,ticketState,supportSummary} from '../lib/seat-support.js';

process.env.DEVICE_BINDING_SECRET='local-test-seat-proof-key';
const time=ms=>new Date(Date.now()+ms).toISOString();
const image='data:image/png;base64,'+(await sharp({create:{width:20,height:16,channels:3,background:'#f75b12'}}).png().toBuffer()).toString('base64');
function fixture(){
  const o={id:randomUUID(),order_number:'00307',service_type:'crunchyroll',status:'delivered',payment_status:'paid',
    primary_login_used:true,otp_confirmed_at:time(-60000),reset_login_used:false,expires_at:time(86400000*16)};
  const s={id:randomUUID(),assigned_at:time(-3600000),profile_number:2,email_account_id:randomUUID(),status:'active',
    email_accounts:{is_active:true,account_mode:'shared',service_type:'crunchyroll'},orders:o};
  const state={grants:0,saves:0,t:null,rate:true};
  const token=supportUrl(s,o).split('#')[1];
  const db=async(path,options={})=>{
    if(path==='rpc/take_public_rate_limit')return Response.json(state.rate);
    if(path.startsWith('account_assignments?'))return Response.json(path.includes(o.id)?[s]:[]);
    if(path.startsWith('compensation_requests?')&&options.method==='POST'){
      if(state.t)return Response.json({code:'23505'},{status:409});
      state.saves++;
      state.t={...JSON.parse(options.body),id:randomUUID(),created_at:time(-100)};
      return Response.json([state.t]);
    }
    if(path.startsWith('compensation_requests?'))return Response.json(state.t?[state.t]:[]);
    if(path==='rpc/review_seat_logout'){
      const data=JSON.parse(options.body);
      assert.equal(data.p_order,o.id);assert.equal(data.p_action,'confirm');assert.equal(data.p_id,state.t.id);assert.equal(data.p_assignment,s.id);
      if(o.login_grant_until)return Response.json({status:'unavailable'});
      o.login_grant_until=time(86400000);state.grants++;
      return Response.json({status:'ok'});
    }
    throw Error('unexpected data read');
  };
  const res=()=>({status(n){this.n=n;return this},json(value){return {n:this.n,...value}}});
  const send=(data={})=>seatSupport({method:'POST',headers:{host:'anime.advpro.app','x-vercel-forwarded-for':'192.0.2.2'},
    body:{token,action:'status',...data}},res(),db);
  const submit=(data={})=>send({action:'submit',device:'iPhone 14',os:'iOS 18',proof:image,loggedOut:true,logoutDeclaration:'logout-v2',...data});
  const grant=(data={})=>grantSeatLogin({method:'POST',body:{orderId:o.id,ticketId:state.t?.id,assignmentId:s.id,confirmed:true,...data}},res(),db,'owner@example.org');
  const accept=()=>Object.assign(state.t,{status:'approved',reset_status:'approved_ready',reviewed_at:time(-50),reset_approved_expires_at:time(86400000)});
  return {s,o,state,token,send,submit,grant,accept};
}
test('signed link is scoped to the original order, profile, account, assignment and term',async()=>{
  const {send,s,o,token,state}=fixture();
  assert.deepEqual(await send(),{n:200,orderNumber:'00307',profile:2,state:'none'});
  assert.equal((await send({token:token.replace(o.id,randomUUID())})).n,404);
  assert.equal((await send({token:token.replace(/\.\d+\./,'.1999999999999.')})).n,404);
  for(const [item,key,value] of [[s,'id',randomUUID()],[s,'assigned_at',time(-18000)],[s,'profile_number',3],[s,'email_account_id',randomUUID()],
    [s,'released_at',time(-1)],[o,'archived_at',time(-1)],[o,'status','cancelled'],[o,'payment_status','refunded'],[o,'expires_at',time(-1)],[s.email_accounts,'account_mode','private']]){
    const old=item[key];item[key]=value;assert.equal((await send()).n,404,key);item[key]=old;
  }
  state.rate=false;assert.equal((await send()).n,429);
});
test('proof, logout, device and system required; duplicate requests never expose evidence or secrets',async()=>{
  const {submit,send,state,o,s}=fixture();
  for(const bad of [{device:''},{os:'x'},{loggedOut:false},{logoutDeclaration:undefined},{logoutDeclaration:true},{logoutDeclaration:'old'},{proof:''},{proof:'data:image/jpeg;base64,AAAA'},{device:'<img onload=test>'}]){
    assert.equal((await submit(bad)).n,400);
  }
  const [one,two]=await Promise.all([submit({orderId:randomUUID()}),submit()]);
  assert.equal(one.state,'pending');assert.deepEqual(one,two);assert.equal(state.saves,1);
  assert.match(state.t.customer_note,/حظر الطلب/);assert.equal(state.t.order_id,o.id);assert.equal(state.t.old_email_account_id,s.email_account_id);
  assert.match(state.t.evidence_image_phash,/^[01]{64}$/);assert.equal(state.t.proof_image_data,image);assert.equal(state.t.ticket_category,'otp_device_reset');
  assert.equal((await send()).state,'pending');assert.doesNotMatch(JSON.stringify(await send()),/image|iPhone|customer|email|password|device|tracking|grant/);
  assert.equal(supportSummary(s,o,state.t).link,null);
});
test('only an approved matching proof enables one owner grant, including simultaneous requests',async()=>{
  const {s,o,state,submit,grant,accept,send}=fixture();
  await submit();
  assert.equal((await grant()).n,409);
  accept();
  assert.equal((await send()).state,'accepted');
  for(const bad of [{assignmentId:randomUUID()},{ticketId:randomUUID()},{orderId:randomUUID()},{confirmed:false}]){
    assert.ok((await grant(bad)).n>=400);
  }
  assert.equal(state.grants,0);
  const decisions=await Promise.all([grant(),grant()]);
  assert.equal(decisions.filter(x=>x.ok).length,1);assert.equal(state.grants,1);
  assert.equal(ticketState(o,state.t),'opened');assert.equal((await send()).state,'accepted');assert.equal((await grant()).n,409);
  o.login_grant_used_at=time(0);o.login_grant_until=null;
  assert.equal(ticketState(o,state.t),'consumed');assert.equal((await send()).state,'accepted');assert.equal((await grant()).n,409);
  assert.equal(s.profile_number,2);assert.equal(o.status,'delivered');
});
test('blocked, stale, expired and rejected tickets cannot unlock another code',async()=>{
  const {s,o,state,submit,grant,accept}=fixture();await submit();accept();
  for(const [item,key,value] of [[o,'primary_login_used',false],[o,'proof_verdict','CONFLICT'],[o,'vault_frozen',true],[o,'reset_login_used',true],
    [state.t,'status','rejected'],[state.t,'reset_status','rejected'],[state.t,'old_email_account_id',randomUUID()],[state.t,'proof_image_mime',null],
    [state.t,'reset_approved_expires_at',time(-1)],[s,'assigned_at',time(0)]]){
    const old=item[key];item[key]=value;assert.equal((await grant()).n,409,key);item[key]=old;
  }
  assert.equal(ticketState(o,state.t,Date.parse(state.t.reset_approved_expires_at)),'expired');
  assert.equal(state.grants,0);
});
test('admin permission, ticket handling and portal verification are all server-side',async()=>{
 const files=await Promise.all(['api/admin/operations.js','api/public/track.js','lib/admin-extra-handlers.js','ui/admin-dashboard.html'].map(name=>readFile(new URL('../'+name,import.meta.url),'utf8')));
 assert.match(files[0],/seat-login-grant'[\s\S]{0,240}admin.email!==primaryAdminEmail\(\)[\s\S]{0,150}grantSeatLogin/);
 assert.match(files[1],/session_proof_hash:proofHash/);
 assert.doesNotMatch(files[1],/reset_waiting_grant|login_grant_until/);
 const guard=files[2].indexOf("ticket.ticket_category==='otp_device_reset'");
 assert.ok(guard>=0&&guard<files[2].indexOf('rpc/proof_resolve_compensation'));
 assert.match(files[3],/تم إرسال طلب تعويض/);
});

test('owner attempts and audit data never reach either customer response',async()=>{
  const {send,o}=fixture();
  const before=await send();
  const privateData={login_grant_until:time(5000),login_grant_used_at:time(-1000),owner:true,reason:'owner note',otp_last_delivery_at:time(-2000)};
  Object.assign(o,privateData);
  assert.deepEqual(await send(),before);
  const ready={status:'ready_primary'};
  assert.deepEqual(publicOtp({...ready,...privateData}),publicOtp(ready));
  const html=await readFile(new URL('../ui/seat-help.html',import.meta.url),'utf8');
  assert.doesNotMatch(html,/login_grant|opened:|consumed:|محاولة المالك/);
});

test('each owner seat displays reset below seat release and only an approved ticket enables it',async()=>{
  const html=await readFile(new URL('../ui/admin-dashboard.html',import.meta.url),'utf8');
  const render=runInNewContext(html.slice(html.indexOf('function supportPanel('),html.indexOf('function focusSupportRecord('))+';supportPanel',{esc:String,icon:()=>''});
  const seat={orders:{id:'customer',order_number:'33'},support:{owner:true,canManage:true,state:'none',link:'https://example.org/seat-help#example'}};
  assert.match(render(seat,0),/data-help-copy/);
  assert.match(render(seat,0),/data-seat-reset[\s\S]+data-help-grant disabled/);
  Object.assign(seat.support,{state:'accepted',canGrant:true,ticketId:'ticket',until:time(60000)});
  assert.match(render(seat,0),/data-help-grant\s*>/);
  seat.support.until=time(-1);
  assert.match(render(seat,0),/data-help-grant disabled/);
  seat.support.owner=false;
  assert.doesNotMatch(render(seat,0),/data-help-grant/);
  assert.match(render(seat,0),/data-seat-reset[\s\S]+disabled>تصفير الكود<.*متاح للمالك فقط/);
});

test('seat update is scoped, opaque and sent once after confirmation, never after approval alone',async t=>{
  const {seatUpdates}=await import('../lib/seat-updates.js');
  const {createHash}=await import('node:crypto');
  const {s,o,submit,accept,grant}=fixture();
  await submit();
  const env={SUPABASE_URL:'https://tfnhetjuteptcopgwtoj.supabase.co',SUPABASE_ANON_KEY:'sb_publishable_test'};
  for(const [k,v] of Object.entries(env)){
    const before=process.env[k];
    t.after(()=>{if(before==null)delete process.env[k];else process.env[k]=before});
    process.env[k]=v;
  }
  const sent=[];
  t.mock.method(globalThis,'fetch',async(url,opt)=>{
    sent.push({url,body:JSON.parse(opt.body)});return Response.json({});
  });
  const view=seatUpdates(o.id,s.id);
  assert.notEqual(view.topic,seatUpdates(randomUUID(),s.id).topic);
  assert.notEqual(view.topic,seatUpdates(o.id,randomUUID()).topic);
  assert.deepEqual(Object.keys(view).sort(),['key','topic']);
  assert.equal((await grant()).n,409);
  accept();
  assert.equal(sent.length,0);
  await Promise.all([grant(),grant()]);
  assert.equal(sent.length,1);
  const [message]=sent[0].body.messages;
  assert.equal(message.topic,view.topic);
  assert.deepEqual(Object.keys(message.payload),['nonce']);
  assert.equal(createHash('sha256').update(message.payload.nonce).digest('hex'),view.topic);
  assert.ok(!JSON.stringify(sent).includes(o.id)&&!JSON.stringify(sent).includes(s.id));
  for(const key of ['sb_secret_fixture','x.'+Buffer.from(JSON.stringify({role:'service_role',ref:'tfnhetjuteptcopgwtoj'})).toString('base64url')+'.x']){
    process.env.SUPABASE_ANON_KEY=key;
    assert.equal(seatUpdates(o.id,s.id),undefined);
  }
});

test('the read-only seat hint removes server fields before serialization',async()=>{
  const {takeSeatView}=await import('../lib/seat-updates.js');
  const order={device_bind_token_hash:'current',login_grant_binding:'current',login_grant_account:'seat-parent',
    login_grant_until:time(60000),otp_last_delivery_at:time(-1000),empty_window_retries:0};
  const allowed=takeSeatView(order);
  assert.equal(allowed('seat-parent'),true);
  assert.equal(allowed('another-parent'),false);
  assert.deepEqual(order,{device_bind_token_hash:'current'});
});

test('only the signed status link for the blocked order shows the owner rejection reason',async()=>{
  const {o,state,submit,send,s}=fixture();
  await submit();
  o.status='suspended';
  assert.equal((await send()).n,404);
  Object.assign(state.t,{status:'rejected',decision_reason:'الصورة لا تخص الطلب',order_blocked_at:time(-1)});
  assert.deepEqual(await send(),{n:200,orderNumber:o.order_number,profile:2,state:'rejected',orderBlocked:true,rejectionReason:state.t.decision_reason});
  assert.equal((await submit()).n,404);
  state.t.old_email_account_id=randomUUID();
  assert.equal((await send()).n,404);
  state.t.old_email_account_id=s.email_account_id;
  s.profile_number=3;
  assert.equal((await send()).n,404);
});
