import { claimReward, invitePayload, recordRewardUse } from '../lib/invite-reward.js';
import { createDeviceBinding } from '../lib/device-binding.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import { readFile,readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { sealReferral,readReferral,refPattern } from '../lib/ref-cookie.js';
import { reviewInput,sallaFacts } from '../lib/order-engagement.js';

test('invitation authenticity and expiry, Salla facts and review moderation',async()=>{
  const cookie='advpro_ref='+await sealReferral('ABCD234','secret');
  assert.equal((await readReferral(cookie,'secret')).code,'ABCD234');
  assert.equal(await readReferral(cookie+'X','secret'),null);
  assert.equal(await readReferral(cookie,'wrong'),null);
  assert.equal(await readReferral('advpro_ref='+await sealReferral('ABCD234','secret',Date.now()-604800001),'secret'),null);
  const facts=sallaFacts({id:1,date:{date:'2026-12-01 03:00:00'},status:{slug:'completed'},payment_status:'paid',amounts:{total:{amount:'15',currency:'SAR'}},customer:{orders_count:2}},1);
  assert.equal(facts.created,'2026-12-01T00:00:00.000Z');
  assert.ok(facts.fulfilled && facts.paid && facts.orders===2);
  for (const comment of ['https://example.org','٠٥٠١٢٣٤٥٦٧','test.com','حقير']) assert.equal(reviewInput({comment,rating:4}).p_public,false);
  assert.equal(reviewInput({rating:5,comment:'<script>'}),null);
  assert.equal(reviewInput({rating:5,comment:'a'.repeat(241)}),null);
  assert.deepEqual(reviewInput({rating:5,tags:['سرعة التسليم','تأخر الرد']}).p_tags,['سرعة التسليم']);
});

test('verified order: atomic reviews, claims, cancellation and coupon allocation',async t=>{
  const pg=new PGlite({extensions:{pgcrypto}});
  t.after(()=>pg.close());
  const dir=new URL('../supabase/migrations/',import.meta.url);
  await pg.exec('create role anon;create role authenticated;create role service_role;create schema auth;create table auth.users(id uuid primary key)');
  for(const file of (await readdir(dir)).filter(f=>f.endsWith('.sql')).sort()){
    if(file==='20261203030000_admin_pgcrypto_search_path.sql') await pg.exec('create schema extensions;alter extension pgcrypto set schema extensions');
    await pg.exec(await readFile(new URL(file,dir),'utf8'));
  }
  const sql=async (expr,...args)=>(await pg.query('select '+expr+' as result',args)).rows[0].result;
  const ids=[];
  for(let i=0;i<9;i++){
    ids.push(await sql("loyalty_ingest_salla_order($1,'merchant','Fixture',$2,$3,$4,'Test',$5,'Test','crunchyroll',90,true,90,null,'[]'::jsonb)",'e'+i,String(500+i),String(100+i),String(200+i),'051234560'+i));
  }
  await pg.exec("update orders set status='delivered',device_bind_token_hash='bound'");
  const clicked=new Date(Date.now()-3600000).toISOString();
  const run=(i,code=null,opts={})=>sql("order_engagement($1,'bound',$2,$3,$4,$5,$6,$7,15)",ids[i],opts.device||'d'+i,opts.ip||'ip'+i,code,opts.manual?null:clicked,!!opts.manual,
    {id:String(500+i),created:new Date(Date.now()-60000).toISOString(),amount:15,orders:1,paid:true,fulfilled:true,...opts});
  const {code}=(await run(0)).program;
  assert.match(code,refPattern);
  assert.equal((await run(0,code)).reason,'self_referral');
  assert.equal((await run(1,code,{device:'d0'})).reason,'duplicate_device');
  assert.equal((await run(1,code,{ip:'ip0'})).reason,'self_referral');
  assert.equal((await run(1,code,{created:clicked})).reason,'order_before_click');
  assert.equal((await run(1,code,{amount:14})).reason,'below_min_amount');
  assert.equal((await run(1,code,{orders:2})).reason,'existing_customer');
  assert.equal((await run(1,code)).reason,'awaiting_vault_unlock');
  assert.equal((await run(0)).program.pending,1);
  const rate=()=>sql("submit_verified_review($1,'bound',5,'good','{}',true)",ids[1]);
  assert.equal(await rate(),'locked');
  await pg.exec("insert into audit_logs(actor_type,action,entity_type,entity_id,created_at) select 'system','customer_credential_reveal','order',id,now()-interval '23 hours' from orders");
  assert.equal(await sql('(select first_vault_unlock_at is not null from orders where id=$1)',ids[1]),true);
  assert.equal(await rate(),'locked');
  await pg.exec("update orders set first_vault_unlock_at=now()-interval '24 hours'");
  assert.deepEqual(await Promise.all([rate(),rate()]),['saved','duplicate']);
  assert.equal((await run(1)).reason,'qualified');
  assert.equal((await run(1,code)).reason,'duplicate_order');
  assert.equal((await run(2,code,{manual:true})).reason,'qualified');
  assert.equal((await run(2,code,{manual:true})).reason,'duplicate_claim');
  for(let i=3;i<=5;i++) assert.equal((await run(i,code)).reason,'qualified');
  assert.equal((await run(0)).program.rewardStatus,'eligible');
  await pg.query("update orders set payment_status='refunded' where id=$1",[ids[5]]);
  assert.equal((await run(0)).program.count,4);
  await pg.exec("insert into unused_coupons(code) values ('UNIQUE-1'),('UNIQUE-2')");

  const previous=process.env.DEVICE_BINDING_SECRET;
  process.env.DEVICE_BINDING_SECRET='coupon-fixture';
  t.after(()=>{if(previous)process.env.DEVICE_BINDING_SECRET=previous;else delete process.env.DEVICE_BINDING_SECRET;});
  const binding=createDeviceBinding({headers:{}},ids[0]);
  const order={id:ids[0],device_bind_token_hash:binding.tokenHash,reminder_email:'test@example.invalid'};
  await pg.query('update orders set device_bind_token_hash=$2 where id=$1',[order.id,binding.tokenHash]);
  const request={headers:{cookie:'advpro_device_id='+binding.cookie}};
  const db=async(path,options)=>{
    assert.equal(path,'rpc/claim_invite');
    const params=JSON.parse(options.body);
    return Response.json(await sql('claim_invite($1,$2,$3,$4,$5,$6)',...Object.values(params)));
  };
  const claim=async (fetcher,req=request,options={})=>{
    const response={setHeader(){},status(n){this.statusCode=n;return this;},json(body){this.body=body;return this;}};
    return claimReward(db,req,response,order,{access:async()=>'fixture',fetcher,defer:p=>void p,send:async()=>{},...options});
  };
  assert.equal((await claim(()=>assert.fail())).statusCode,403);
  assert.equal((await run(6,code)).reason,'qualified');
  assert.equal((await claim(()=>assert.fail(),{headers:{cookie:'advpro_device_id=wrong'}})).statusCode,403);
  assert.equal(await sql('(select count(*)::int from unused_coupons where assigned_to is not null)'),0);
  const status=()=>sql('invite_progress($1)',ids[0]);
  const reset=async()=>{await pg.query('delete from order_invite_rewards where referrer_order_id=$1',[ids[0]]);await status();};
  const payload=invitePayload('ADV10-ABCDE',Date.parse('2026-12-30T21:01:00Z'));
  assert.deepEqual(payload,{code:'ADV10-ABCDE',type:'percentage',amount:10,usage_limit:1,usage_limit_per_user:1,
    free_shipping:false,start_date:'2026-12-31',expiry_date:'2027-01-03',exclude_sale_products:false,
    applied_in:'all',status:'active',is_apply_with_offer:false});
  let writes=0,mails=0;
  const create=async(url,init)=>{
    assert.equal(url,'https://api.salla.dev/admin/v2/coupons');
    assert.equal(init.method,'POST');
    const body=JSON.parse(init.body);
    assert.match(body.code,/^ADV10-[A-HJ-NP-Z2-9]{5}$/);
    assert.deepEqual(body,invitePayload(body.code));
    writes++;
    await new Promise(resolve=>setTimeout(resolve,90));
    return Response.json({data:{id:47,code:body.code}});
  };
  const results=await Promise.all([1,2,3].map(()=>claim(create,request,{send:async()=>{mails++}})));
  assert.deepEqual(results.map(r=>r.statusCode),[200,200,200]);
  assert.equal(writes,1);assert.equal(mails,1);
  const issued=results[0].body;
  assert.ok(results.every(r=>r.body.coupon===issued.coupon && r.body.coupon_expires_at===issued.coupon_expires_at));
  assert.equal((await claim(create)).body.coupon,issued.coupon);assert.equal(writes,1);
  assert.equal(await sql("(select coupon_expires_at-coupon_issued_at=interval '72 hours' from order_invite_rewards)"),true);
  await recordRewardUse(async(path,opts)=>{
    assert.ok(path.includes(issued.coupon));
    await pg.query('update order_invite_rewards set used_at=$1 where pending_coupon_code=$2',[JSON.parse(opts.body).used_at,issued.coupon]);
    return Response.json({});
  },{coupon:{code:issued.coupon}});
  assert.equal((await status()).rewardStatus,'used');
  await reset();
  let lost;
  const failure=await claim(async(url,init)=>{lost=JSON.parse(init.body).code;throw Error('timeout');});
  assert.equal(failure.statusCode,503);assert.doesNotMatch(failure.body.message,/timeout/);
  assert.equal((await status()).rewardStatus,'pending_fulfillment');
  const recovered=await claim(async(url,init)=>{
    assert.ok(url.endsWith('?keyword='+lost));assert.equal(init.method,'GET');
    return Response.json({data:[{id:88,code:lost,type:'percentage',amount:{amount:10,currency:'SAR'},usage_limit:1,usage_limit_per_user:1}]});
  });
  assert.equal(recovered.body.coupon,lost);
  await reset();
  let refreshes=0,collisions=0;
  const recoveredAuth=await claim(async(url,init)=>{
    if(init.headers.authorization==='Bearer fixture')return Response.json({},{status:401});
    if(collisions++<3)return Response.json({error:{fields:{code:['duplicate']}}},{status:422});
    return create(url,init);
  },request,{refresh:async({force})=>{assert.ok(force);refreshes++;return 'fresh';}});
  assert.equal(refreshes,1);assert.equal(recoveredAuth.statusCode,200);
  for(const error of [403,500]){
    await reset();
    assert.equal((await claim(async()=>Response.json({},{status:error}))).statusCode,503);
    assert.equal((await status()).rewardStatus,'pending_fulfillment');
  }
  await reset();
  await pg.exec("update order_invite_rewards set reward_status='claiming',claim_id=gen_random_uuid(),claimed_at=now()-interval '61 seconds',pending_coupon_code='ADV10-TT234',proposed_at=now()-interval '61 seconds'");
  assert.equal((await claim(async()=>Response.json({data:[{code:'ADV10-TT234',id:9,amount:10}]}))).body.coupon,'ADV10-TT234');
});
