import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { isoHandler, completion, createCircuit } from '../lib/iso-api.js';
import { matchGuide, unresolved } from '../lib/iso-guide.js';
import { guide, labels, redact, meaningful, cleanAssistantText, fallbackGuide } from '../lib/iso-guide.js';
import { createDeviceBinding } from '../lib/device-binding.js';

test('public lookup footers remain independent of the order details bar',async()=>{
  const source=name=>readFile(new URL('../ui/'+name,import.meta.url),'utf8');
  const [home,footer,anime,track]=await Promise.all(['single-order-home-shell.html','lookup-footer.html','crunchyroll-portal.html','order-track.html'].map(source));
  assert.doesNotMatch(home+footer,/<iso-bar/);
  assert.match(footer,/<footer class="clean-footer"/);
  assert.match(anime, /<!--lookup-footer-->/);
  assert.match(footer, /class="footer-badges"/);
  assert.match(anime,/<iso-bar id="detailsFooter" hidden>/);
  assert.match(anime,/lookupFooter\.hidden=details;.*\$\('detailsFooter'\)\.hidden=!details/);
  assert.doesNotMatch(anime,/document\.querySelector\('\.clean-footer'\)\.hidden=true/);
  assert.match(track,/class="order-portal order-details"[\s\S]+<iso-bar><\/iso-bar>/);
  assert.doesNotMatch(track,/<footer class="dashboard-footer"/);
});

test('ISO has eight state guides, no raw markup, stable prefix and a six-message window',()=>{
  for(const state of Object.keys(labels))assert.equal(guide(state).length,4);
  for(const text of ['ههه','؟!','٠١٢٣','ه'])assert.equal(meaningful(text),false);
  const safe=cleanAssistantText('### **الخطوة** ****\n<script>alert()</script> [x](javascript:test) https://evil.example');
  assert.doesNotMatch(safe,/###|\*{3}|<|javascript:|https:/);
  assert.match(safe,/\*\*الخطوة\*\*/);
  assert.doesNotMatch(redact('رمز التفعيل ١٢٣٤٥٦ كلمة المرور: Secret44! test@demo.com sk-example123456'),/Secret|demo|١٢٣|sk-/);
  assert.doesNotMatch(redact('كلمة المرور TestPassword'),/TestPassword/);
  assert.match(cleanAssistantText('خطأ E403'),/E403/);
  assert.equal(cleanAssistantText('أوقف **VPN** مؤقتاً'),'أوقف VPN مؤقتاً');
  assert.equal(cleanAssistantText('- أ\n- ب\n- ج\n- د\n- هـ\nتواصل مع الدعم الفني'),'1. أ\n2. ب\n3. ج\n4. د\nتواصل مع الدعم الفني');
  assert.equal(meaningful('اباباباب'),false);
  const a=completion({portal:'inquiry'},Array.from({length:15},(_,i)=>({role:i%2?'user':'assistant',content:String(i)})),'سؤالي');
  assert.equal(a.messages[0].content,completion({},[],'').messages[0].content);
  assert.equal(a.messages.length,8);
  assert.equal(a.messages.at(-1).role,'user');
  assert.equal(a.max_tokens,400);
});

test('Arabic direct questions stay local, specific follow-ups go to the provider',()=>{
  for(const q of ['اِخْتَفَت البيانات!','تأخّر الرمز','نفس جهازي لكن يظهر جهاز مختلف','تنبيه VPN','كيف أعرف الملف المخصص؟']){
    const topic=matchGuide(q,'active_delivered');
    assert.ok(guide(topic.state,true)[topic.chip][1]);
  }
  assert.equal(matchGuide('اختفت البيانات بعد محاولة التفعيل الثانية','active_delivered'),undefined);
  assert.ok(['نفس المشكلة','ما ضبط','ما اشتغل'].every(unresolved));
  assert.equal(unresolved('اشتغل الآن'),false);
});

test('breaker forgets older or interrupted failures and reopens after three minutes',()=>{
  let now=0;
  const c=createCircuit(()=>now);
  for(let i=0;i<4;i++)c.failure();
  now=120001;c.failure();
  assert.equal(c.open(),false);
  c.success();
  for(let i=0;i<4;i++)c.failure();
  assert.equal(c.open(),false);
  c.failure();now+=179999;
  assert.ok(c.open());
  now++;assert.equal(c.open(),false);
});

test('fallback respects the question and activation timer',()=>{
  assert.match(fallbackGuide('active_delivered',true,'عندي مشكلة بالشبكة'),/VPN/);
  assert.doesNotMatch(fallbackGuide('active_delivered',false,'لماذا لا يعمل التطبيق؟'),/60 ثانية/);
  assert.match(fallbackGuide('awaiting_otp_approval',true,'لم يصل الرمز',true),/انتهت نافذة/);
});

test('ISO authenticates every operation and commits only complete turns under a database lease',async t=>{
  const pg=new PGlite();
  t.after(()=>pg.close());
  await pg.exec('create role anon;create role authenticated;create role service_role;create table orders(id uuid primary key,device_bind_token_hash text);');
  await pg.exec(await readFile(new URL('../supabase/migrations/20261218210000_iso_conversations.sql',import.meta.url),'utf8'));
  process.env.DEVICE_BINDING_SECRET='test-iso-binding';
  process.env.DEEPSEEK_API_KEY='fixture';
  const order={id:randomUUID(),status:'delivered',locked_os_name:'Windows',account_assignments:{profile_number:3},password:'private',otp:'987654'};
  const binding=createDeviceBinding({},order.id);
  order.device_bind_token_hash=binding.tokenHash;
  await pg.query('insert into orders values ($1,$2)',[order.id,binding.tokenHash]);
  let provider=503,requests=0,latestMessages;
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    requests++;
    const body=JSON.parse(options.body);
    latestMessages=body.messages;
    assert.equal(body.model,'deepseek-flash');
    assert.equal(body.thinking.type,'disabled');
    assert.equal(body.max_tokens,400);
    assert.ok(body.messages.length<=8);
    assert.equal(body.temperature,0.3);
    assert.equal(JSON.parse(body.messages[1].content).orderState,'active_delivered');
    assert.equal(JSON.parse(body.messages[1].content).portal,'inquiry');
    assert.equal(JSON.parse(body.messages[1].content).assignedProfileNumber,3);
    assert.doesNotMatch(options.body,/987654|private|fixture|example\.com|SecretWord|123456/);
    return Response.json({choices:[{message:{content:'### نص **آمن** ****'}}]},{status:provider});
  });
  const buckets=new Map();
  let unavailable=false;
  const db=async(path,options)=>{
    if(path.startsWith('orders?'))return Response.json([order]);
    if(path.startsWith('audit_logs?'))return Response.json([]);
    if(path==='rpc/take_public_rate_limit'){
      if(unavailable)return Response.json(null,{status:503});
      const limit=JSON.parse(options.body);
      assert.equal(limit.p_limit,20);
      assert.equal(limit.p_window_seconds,3600);
      const key=limit.p_scope+limit.p_key_hash;
      const hits=(buckets.get(key)||0)+1;
      buckets.set(key,hits);
      return Response.json(hits<=limit.p_limit);
    }
    assert.equal(path,'rpc/iso_turn');
    const values=Object.values(JSON.parse(options.body));
    const result=await pg.query('select iso_turn($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) as result',values);
    return Response.json(result.rows[0].result);
  };
  const headers={host:'advpro.app',origin:'https://advpro.app','content-type':'application/json',cookie:'advpro_device_id='+binding.cookie};
  const id=randomUUID();
  let clock=0;
  const circuit=createCircuit(()=>clock);
  delete process.env.ISO_AI_ENABLED;
  async function call(op,body={},overrides={}){
    const res={code:200,setHeader(){},status(n){this.code=n;return this},json(v){return {...v,code:this.code}}};
    return isoHandler({method:'POST',headers:{...headers,...overrides},body:{id,op,nonce:randomUUID(),token:'abcdefghijklmno1234567',...body}},res,db,circuit);
  }
  for(const op of ['list','hide','support','quick','send'])assert.equal((await call(op,{message:'test'},{cookie:'advpro_device_id='+createDeviceBinding({},randomUUID()).cookie})).code,403);
  assert.equal((await call('list',{},{origin:'https://evil.example'})).code,403);
  assert.equal((await call('send',{message:'x'.repeat(301)})).code,400);
  assert.equal((await call('send',{message:'!!!'})).status,'duplicate');
  assert.equal(requests,0);
  for(let i=0;i<15;i++)assert.equal((await call('quick',{chip:i%4})).status,'saved');
  assert.equal((await call('list')).chats.length,0);
  assert.equal(requests,0);
  const message='أحتاج مساعدة test@example.com كلمة المرور: SecretWord الرمز 123456';
  const turn={message,portal:'crunchyroll',orderState:'expired',nonce:randomUUID()};
  const advance=()=>pg.exec('update iso_order_usage set next_send=null');
  process.env.ISO_AI_ENABLED='false';
  assert.equal((await call('send',turn)).status,'local');
  delete process.env.ISO_AI_ENABLED;
  assert.equal((await call('send',{message:'اختفت البيانات'})).status,'guide');
  assert.equal(requests,0);
  assert.equal(buckets.size,0);
  assert.equal((await call('send',turn)).code,503);
  assert.equal(requests,1);
  assert.equal((await call('list')).chats.length,0);
  assert.equal((await pg.query('select conversations_used,lease from iso_order_usage')).rows[0].lease,null);
  await advance();provider=200;
  const replies=await Promise.all(Array.from({length:5},()=>call('send',{...turn,nonce:randomUUID()})));
  assert.equal(replies.filter(r=>r.status==='saved').length,1);
  const restored=(await call('list')).chats[0];
  assert.equal(restored.id,id);
  assert.deepEqual(restored.messages,replies.find(r=>r.status==='saved').messages);
  order.account_assignments=[order.account_assignments];
  assert.equal(requests,2);
  assert.equal((await call('send',turn)).status,'duplicate');
  await call('support');
  assert.equal((await pg.query('select escalated_to_support from iso_conversations')).rows[0].escalated_to_support,true);
  for(let i=1;i<10;i++){
    await advance();
    const reply=await call('send',{message:'مشكلة التفعيل '+i,chip:i===8?3:undefined});
    if(i===8){
      assert.equal(latestMessages.length,8);
      assert.equal(latestMessages.at(-3).content,guide('active_delivered')[3][0]);
      assert.equal(latestMessages.at(-2).content,guide('active_delivered')[3][1]);
    }
    assert.equal(reply.status,'saved');
    assert.equal(reply.closed,i===9);
  }
  assert.equal((await call('list')).chats[0].closed,true);
  assert.equal((await call('send',{message})).status,'limit');
  assert.equal((await call('hide')).status,'ok');
  assert.equal((await call('list')).chats.length,0);
  assert.deepEqual((await pg.query('select messages from iso_conversations where hidden_by_user')).rows[0].messages,[]);
  for(let i=0;i<2;i++){await advance();assert.equal((await call('send',{message,id:randomUUID()})).status,'saved')}
  await advance();
  assert.equal((await call('send',{message,id:randomUUID()})).status,'limit');
  assert.equal((await call('list')).available,false);
  assert.equal(requests,13);
  // A fresh order with simultaneous starts: busy callers retry after the cooldown.
  order.id=randomUUID();
  const second=createDeviceBinding({},order.id);
  order.device_bind_token_hash=second.tokenHash;
  headers.cookie='advpro_device_id='+second.cookie;
  await pg.query('insert into orders values ($1,$2)',[order.id,second.tokenHash]);
  const attempts=Array.from({length:5},()=>({message,id:randomUUID(),nonce:randomUUID()}));
  let waiting=attempts, results=[];
  while(waiting.length){
    await advance();
    const batch=await Promise.all(waiting.map(body=>call('send',body)));
    assert.equal(batch.filter(r=>r.status==='saved').length,results.length<3?1:0);
    results.push(...batch.filter(r=>r.status!=='busy'));
    waiting=waiting.filter((_,i)=>batch[i].status==='busy');
  }
  assert.equal(results.filter(r=>r.status==='saved').length,3);
  assert.equal(results.filter(r=>r.status==='limit').length,2);
  const original=attempts[0];
  assert.equal((await call('send',original)).status,'saved');
  assert.equal((await call('list')).chats.length,3);
  assert.equal(requests,16);
  requests=0;
  async function fresh(){
    order.id=randomUUID();
    const next=createDeviceBinding({},order.id);
    order.device_bind_token_hash=next.tokenHash;
    headers.cookie='advpro_device_id='+next.cookie;
    await pg.query('insert into orders values ($1,$2)',[order.id,next.tokenHash]);
  }
  await fresh();
  buckets.clear();
  unavailable=true;
  assert.equal((await call('send',{message})).status,'fallback');
  assert.equal(requests,0);
  unavailable=false;
  provider=429;
  for(let i=1;i<=22;i++){
    if(i===6){
      assert.equal((await call('send',{message})).status,'local');
      assert.equal(requests,5);
    }
    if(circuit.open())clock+=180001;
    await advance();
    assert.equal((await call('send',{message,id:randomUUID()},{'x-forwarded-for':'192.0.2.'+i})).status,'fallback');
  }
  assert.equal(requests,20,'failed attempts remain bounded even across IP changes');
  assert.equal((await call('list')).chats.length,0);
  await advance();buckets.clear();provider=200;
  for(let c=0;c<3;c++){
    const thread=randomUUID();
    for(let i=0;i<10;i++){
      if(c===2&&i===0)buckets.clear(); // next hourly window
      await advance();
      const body={id:thread,message:'استفسار عن تسجيل الدخول '+i,nonce:randomUUID(),max_tokens:9999,model:'untrusted'};
      const saved=await call('send',body);
      assert.equal(saved.status,'saved');
      assert.equal((await call('send',body)).status,'saved');
      assert.equal(saved.messages.length,2*(i+1));
    }
    await advance();
    assert.equal((await call('send',{id:thread,message})).status,'limit');
    await call('hide',{id:thread});
  }
  assert.equal((await call('send',{id:randomUUID(),message})).status,'limit');
  assert.equal(requests,50,'only thirty successful calls even after retries and deletions');
  await fresh();
  buckets.clear();
  for(let i=0;i<20;i++){
    clock+=31000;
    await advance();
    provider=503;
    await call('send',{message});
  }
  await fresh();
  provider=200;
  assert.equal((await call('send',{message})).status,'fallback');
  assert.equal(requests,70,'one IP stays capped across orders');
  // A disconnected browser must cancel the upstream request and release the lease.
  buckets.clear();
  await advance();
  const client=new AbortController();
  let cancelled=false;
  globalThis.fetch=async(url,options)=>{
    client.abort();
    cancelled=options.signal.aborted;
    options.signal.throwIfAborted();
  };
  const res={setHeader(){},status(code){this.code=code;return this},json(){return this.code}};
  assert.equal(await isoHandler({headers,method:'POST',signal:client.signal,body:{
    op:'send',id:randomUUID(),nonce:randomUUID(),token:'abcdefghijklmno1234567',message
  }},res,db),503);
  assert.equal(cancelled,true);
  assert.equal((await call('list')).chats.length,0);
  assert.deepEqual((await pg.query('select conversations_used,lease from iso_order_usage where order_id=$1',[order.id])).rows[0],
    {conversations_used:0,lease:null});
});
