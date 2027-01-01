import { createDeviceBinding } from '../lib/device-binding.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { compensationEligibility, handleCustomerLoyalty, normalizeLoyaltyPhone } from '../lib/customer-loyalty.js';
import { normalizeLoyaltyOrder } from '../lib/loyalty-login-input.js';
import { syncProductLoyaltyPointsToSalla } from '../lib/salla-loyalty-badge.js';

const directory = new URL('../supabase/migrations/', import.meta.url);
const phone = '966512345678';

test('loyalty phone normalization accepts local and international Saudi formats', () => {
  for (const mobile of ['0512345678', '512345678', '966512345678', '+966512345678', '+٩٦٦ (٠٥١) ٢٣٤-٥٦٧٨']) {
    assert.equal(normalizeLoyaltyPhone(mobile), phone);
  }
  assert.equal(normalizeLoyaltyPhone('33'), null);
  assert.equal(normalizeLoyaltyOrder(' # ٣ ۳ '), '33');
  assert.equal(normalizeLoyaltyOrder('33#'), '33');
  assert.equal(normalizeLoyaltyOrder('33x'), null);
});

const response = () => ({
  headers: {},
  setHeader(key, value) { this.headers[key] = value; return this; },
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

test('the hub verifies phone and order, awards points and issues a single coupon across concurrent requests', async context => {
  const pg = new PGlite({ extensions: { pgcrypto } });
  context.after(() => pg.close());
  await pg.exec('create role anon; create role authenticated; create role service_role; create schema auth; create table auth.users(id uuid primary key);');
  let postCutoffIngest;
  for (const file of (await readdir(directory)).filter(name => name.endsWith('.sql')).sort()) {
    if (file === '20261219190000_archive_prelaunch_points.sql') continue;
    if (['20261219170000_five_points_per_item.sql','20261219175102_new_purchase_cutoff.sql'].includes(file)) continue; // Exercise pre-migration balances first.
    if (file==='20261203030000_admin_pgcrypto_search_path.sql') await pg.exec('create schema extensions; alter extension pgcrypto set schema extensions;');
    try {
      let ddl=await readFile(new URL(file,directory),'utf8');
      // Defer only the ingestion function that requires the new loyalty columns.
      // The OTP migrations depend on the inventory schema being installed in sequence.
      if(file==='20261229160000_exclusive_inventory.sql'){
        postCutoffIngest=ddl.slice(ddl.indexOf('create or replace function public.loyalty_ingest_salla_order('),
          ddl.indexOf('create or replace function public.admin_activate_order_with_account('));
        assert.ok(postCutoffIngest.includes('loyalty_ordered_at'));
        ddl=ddl.replace(postCutoffIngest,'');
      }
      await pg.exec(ddl);
    }
    catch (error) { throw new Error(file + ': ' + error.message, { cause: error }); }
  }
  const scalar = async (command, params = []) => (await pg.query('select ' + command + ' as result', params)).rows[0].result;
  const lease=await scalar("(select lease from claim_salla_poll('shop'))");
  await context.test('idle Salla dispatch is every fifteen minutes and real activity switches to two minutes',async()=>{
    const due=minute=>scalar("salla_backup_due('2027-01-01 12:00:00+00'::timestamptz+make_interval(mins=>$1))",[minute]);
    assert.equal(await due(2),false);
    const minutes=async()=> (await pg.query("select n from generate_series(0,59) n where salla_backup_due('2027-01-01 12:00:00+00'::timestamptz+make_interval(mins=>n)) order by n")).rows.map(r=>r.n);
    assert.deepEqual(await minutes(),[0,15,30,45]);
    await pg.exec("insert into processed_webhook_events(provider,event_id,event_type,payload_hash,processed_at) values('salla','reconcile:123','order.updated','test','2027-01-01 12:00:00+00')");
    assert.equal(await due(2),false);
    await pg.exec("update processed_webhook_events set event_id='live' where event_id='reconcile:123'");
    assert.equal(await due(2),true);
    assert.deepEqual(await minutes(),[0,2,4,6,8,10,12,14,15,30,45]);
    assert.equal(await due(5),false);
    assert.equal(await due(16),false);
    await pg.exec("delete from processed_webhook_events where event_id='live'");
    await pg.exec("insert into salla_poll_orders(merchant,order_id,revision,created_at,retry_at) values('shop','9','new','2027-01-01 12:01:00+00',null)");
    assert.equal(await due(2),true);
    assert.equal(await due(16),false);
    await pg.exec("delete from salla_poll_orders where order_id='9'");
  });
  const ticket=randomUUID();
  await pg.query("insert into salla_poll_dispatch(ticket_hash,expires_at) values(sha256(uuid_send($1::uuid)),now()+interval '29 seconds')",[ticket]);
  assert.equal(await scalar("has_function_privilege('anon','accept_salla_poll(uuid)','execute')"),false);
  assert.equal(await scalar("accept_salla_poll($1)",[randomUUID()]),false);
  assert.equal(await scalar("accept_salla_poll($1)",[ticket]),true);
  assert.equal(await scalar("accept_salla_poll($1)",[ticket]),false);
  assert.ok(lease);
  assert.equal(await scalar("(select count(*)::int from claim_salla_poll('shop'))"),0);
  const queue=()=>scalar(`(select count(*)::int from queue_salla_poll('shop',$1,
    jsonb_build_array(jsonb_build_object('id','1','revision','a','created_at',now()-interval '6 days'),
      jsonb_build_object('id','2','revision','b','created_at',now()-interval '8 days')),2))`,[lease]);
  assert.equal(await queue(),1);
  assert.equal(await scalar("(select order_id from salla_poll_orders)"),'1');
  await pg.exec("update salla_poll_orders set retry_at=null");
  assert.equal(await queue(),0);
  assert.equal(await scalar("(select next_page from salla_poll_state)"),2);
  await context.test('manual Salla links stay closed across 42 repeats while a new paid revision gets priority',async()=>{
    await pg.exec('begin');
    try {
      assert.equal(await scalar("has_function_privilege('service_role','claim_salla_portal_item(uuid,text)','execute')"),false);
      assert.equal(await scalar("has_function_privilege('anon','finish_salla_poll(text,uuid,text,text,text)','execute')"),false);
      assert.equal(await scalar("has_function_privilege('service_role','finish_salla_poll(text,uuid,text,text,text)','execute')"),true);
      await pg.exec("insert into salla_poll_orders(merchant,order_id,revision,created_at,retry_at) select 'shop',n::text,'v1',now()-interval '1 day',null from generate_series(10,51)n");
      const list=async (revision='v1')=>(await pg.query(`select order_id from queue_salla_poll('shop',$1,
        (select jsonb_agg(jsonb_build_object('id',n::text,'revision',$2::text,'created_at',now()-interval '1 day')) from generate_series(10,51)n),1)`,[lease,revision])).rows;
      assert.deepEqual(await list(),[]);
      assert.deepEqual(await list(),[]);
      await pg.exec("insert into salla_poll_orders(merchant,order_id,revision,created_at,retry_at,failure_count) select 'shop',n::text,'retry',now(),now()-interval '1 hour',2 from generate_series(60,70)n");
      const rows=await list('paid');
      assert.equal(rows.length,6);
      assert.ok(rows.every(row=>Number(row.order_id)<=51));
    } finally {await pg.exec('rollback')}
  });
  await context.test('Salla failures back off, notify once, and recover on a genuine update without accepting stale completions',async()=>{
    await pg.exec('begin');
    try {
      const finish=(reason,revision='a',owner=lease)=>scalar("finish_salla_poll('shop',$1,'1',$2,$3)",[owner,revision,reason]);
      await pg.exec("update salla_poll_orders set retry_at=now() where order_id='1'");
      assert.equal(await finish('items','a',randomUUID()),false);
      assert.equal(await finish('items','stale'),false);
      assert.equal(await finish('transient_items'),true);
      assert.equal(await finish('transient_items'),false);
      assert.equal(await scalar("(select extract(epoch from retry_at-now())::int from salla_poll_orders where order_id='1')"),120);
      assert.equal(await queue(),0);
      await pg.exec("update salla_poll_orders set retry_at=now() where order_id='1'");
      assert.equal(await finish('transient_items'),true);
      assert.equal(await finish('transient_items'),false);
      assert.equal(await queue(),0);
      await pg.exec("update salla_poll_orders set revision='changed' where order_id='1'");
      assert.equal(await queue(),1);
      assert.equal(await finish('items'),true);
      assert.equal(await finish('items'),false);
      assert.equal(await queue(),0);
      assert.equal(await scalar("(select count(*)::int from admin_notifications where dedupe_key='salla-intake:shop:1')"),1);
      await pg.exec("update salla_poll_orders set revision='previous' where order_id='1'");
      assert.equal(await queue(),1);
      assert.equal(await scalar("(select failure_count from salla_poll_orders where order_id='1')"),0);
      assert.equal(await finish(null),true);
      assert.equal(await queue(),0);
    } finally {await pg.exec('rollback')}
  });
  const db = async (path, options) => {
    assert.match(path, /^rpc\/loyalty_[a-z_]+$/);
    const args = JSON.parse(options.body);
    const argsSql = Object.keys(args).map((name, i) => name + ' => $' + (i + 1)).join(',');
    const result = await scalar(path.slice(4) + '(' + argsSql + ')', Object.values(args));
    return Response.json(result);
  };
  await pg.exec(`insert into salla_product_mappings (salla_product_id,product_title,service_type,loyalty_points)
    values ('78','باقة ثلاثة أشهر','crunchyroll',180), ('90','باقة شهر','crunchyroll',50)`);
  const ingest = (event, order, number, mobile = '05 1234 5678') =>
    scalar(`loyalty_ingest_salla_order($1,'merchant','Fixture',$2,$3,'2345','عميل تجريبي',$4,
      'باقة ثلاثة أشهر','crunchyroll',90,true,90,null,
      '[{"id":"78","quantity":1},{"id":"90","quantity":2}]'::jsonb)`, [event,order,number,mobile]);
  const snapshot = customer => scalar(
    "record_salla_order_snapshot('merchant','555','22','under_review',$1,'باقة ثلاثة أشهر','crunchyroll','crunchyroll')",
    [customer],
  );
  const archived = await scalar("record_salla_order_snapshot('merchant','554','21','completed','{}','باقة ثلاثة أشهر','crunchyroll','crunchyroll')");
  await pg.query("update orders set starts_at='2025-01-01T00:00:00Z', duration_days=90, expires_at='2025-04-01T00:00:00Z' where id=$1 and expires_at is null", [archived]);
  assert.equal(await scalar("(select starts_at='2025-01-01T00:00:00Z' and expires_at='2025-04-01T00:00:00Z' from orders where id=$1)", [archived]),true);
  await pg.query("delete from orders where id=$1", [archived]);
  const pending = await snapshot({ name:'عميل تجريبي', city:'Riyadh', street:'Example Street' });
  assert.equal(await scalar("(select payment_status from orders where id=$1)",[pending]),'pending');
  assert.equal(await snapshot({ postal_code:'12345' }),pending);
  const order = await ingest('paid-1', '555', '22');
  assert.equal(order,pending);
  assert.equal(await scalar("(select payment_status from orders where id=$1)",[pending]),'paid');
  assert.equal(await scalar("(select salla_customer_snapshot->>'street' from orders where id=$1)",[pending]),'Example Street');
  assert.equal(await scalar('loyalty_balance($1)', [phone]), 0);
  const clock = async () => (await pg.query('select starts_at, expires_at, warranty_expires_at, duration_days from orders where id=$1',[order])).rows[0];
  assert.deepEqual(await clock(),{starts_at:null,expires_at:null,warranty_expires_at:null,duration_days:90});
  const complete = () => scalar("record_salla_order_snapshot('merchant','555','22','completed','{}','باقة ثلاثة أشهر','crunchyroll','crunchyroll')");
  await complete();
  const fulfilledClock = await clock();
  assert.ok(fulfilledClock.starts_at);
  assert.equal(fulfilledClock.expires_at - fulfilledClock.starts_at,90 * 86400000);
  assert.equal(fulfilledClock.warranty_expires_at - fulfilledClock.starts_at,90 * 86400000);
  await complete();
  await pg.query("update orders set status='delivered' where id=$1", [order]);
  assert.deepEqual(await clock(),fulfilledClock);
  assert.equal(await scalar('loyalty_balance($1)', [phone]), 280);
  await pg.exec("update salla_product_mappings set loyalty_points=999 where salla_product_id='78'");
  await ingest('retry-1', '555', '22');
  assert.equal(await scalar('loyalty_balance($1)', [phone]), 280);

  const manual = await scalar(`loyalty_create_manual_order(jsonb_build_object(
    'store_id',(select id from stores),'customer_id',(select id from customers),'salla_order_id','manual:23',
    'order_number','23','product_name','باقة شهر','customer_phone',$1::text,'service_type','crunchyroll',
    'status','active','requested_account_mode','shared','access_token_hash','fixture',
    'access_token_expires_at',now()+interval '1 day','starts_at',now(),'expires_at',now()+interval '30 days',
    'duration_days',30,'has_warranty',true,'warranty_days',30),false,'','90')`, [phone]);
  assert.equal(manual.code, 'OK');
  assert.equal(await scalar('loyalty_balance($1)', [phone]), 330);

  const previousSecret = process.env.CUSTOMER_HUB_SESSION_SECRET, previousToken = process.env.SALLA_ACCESS_TOKEN;
  process.env.CUSTOMER_HUB_SESSION_SECRET = 'fixture-signing-secret';
  process.env.SALLA_ACCESS_TOKEN = 'fixture-only';
  context.after(() => {
    if (previousSecret === undefined) delete process.env.CUSTOMER_HUB_SESSION_SECRET;
    else process.env.CUSTOMER_HUB_SESSION_SECRET = previousSecret;
    if (previousToken === undefined) delete process.env.SALLA_ACCESS_TOKEN;
    else process.env.SALLA_ACCESS_TOKEN = previousToken;
  });
  const call = (route, body, session, ip = '192.0.2.1') => handleCustomerLoyalty({
    method: 'POST', body, headers: { 'x-vercel-forwarded-for': ip, ...(session && { cookie: session }) },
  }, response(), db, route);
  for (const mobile of ['0512345678', '+966512345678']) {
    const login = await call('hub', { phone: mobile, order_number: ' # ٢٢ ' }, 'advpro_loyalty_session=invalid');
    assert.equal(login.statusCode, 200);
    assert.match(login.headers['Set-Cookie'], /^advpro_loyalty_session=/);
    assert.match(login.headers['Set-Cookie'], /Path=\/; Domain=\.advpro\.app; Max-Age=604800; HttpOnly; Secure; SameSite=Lax/);
    assert.equal(login.body.customer_name, 'عميل تجريبي');
    assert.equal(login.body.orders.length, 2);
    assert.equal(login.body.eligibility.status, 'eligible');
    assert.equal(login.body.membership.level, 'silver');
    assert.ok(login.body.referral.url.startsWith('https://my.advpro.app/?ref='));
  }
  assert.equal((await call('hub', { phone, order_number: '24' })).statusCode, 401);
  const loginResponse = await call('hub', { phone, order_number: '23' });
  const session = loginResponse.headers['Set-Cookie'].split(';')[0];
  assert.equal(loginResponse.body.session, undefined);
  assert.equal((await call('hub', {}, session)).body.total_points, 330);
  const menuBalance = (id, cookie = session) => handleCustomerLoyalty({
    method:'POST', headers:{cookie}, body:{storefrontCustomerId:id},
  }, response(), async (path, options) => {
    if (!path.startsWith('orders?')) return db(path, options);
    const query = new URLSearchParams(path.slice(7));
    assert.equal(query.get('loyalty_phone'), 'eq.' + phone);
    assert.equal(query.get('payment_status'), 'in.(paid,completed)');
    assert.equal(query.get('status'), 'neq.cancelled');
    return Response.json(query.get('customers.salla_customer_id') === 'eq.2345' ? [{id:order}] : []);
  }, 'hub');
  assert.equal((await menuBalance('2345', 'invalid')).statusCode, 401);
  assert.equal((await menuBalance('2345&select=*')).statusCode, 400);
  assert.deepEqual((await menuBalance('9876')).body, {points:null});
  assert.deepEqual((await menuBalance('2345')).body, {points:330});
  const legacy = await handleCustomerLoyalty({ method: 'POST', body: {}, headers: {
    'x-vercel-forwarded-for': '192.0.2.1', authorization: 'Bearer ' + session.split('=')[1],
  } }, response(), db, 'hub');
  assert.equal(legacy.statusCode, 200);
  assert.match(legacy.headers['Set-Cookie'], /^advpro_loyalty_session=/);
  assert.equal((await call('hub', {}, session + 'x')).statusCode, 401);
  const loggedOut = await call('hub', { logout: true }, session);
  assert.equal(loggedOut.statusCode, 200);
  assert.match(loggedOut.headers['Set-Cookie'], /Max-Age=0/);
  const oldBindingSecret=process.env.DEVICE_BINDING_SECRET;
  process.env.DEVICE_BINDING_SECRET='test-device-secret';
  context.after(()=>{if(oldBindingSecret)process.env.DEVICE_BINDING_SECRET=oldBindingSecret;else delete process.env.DEVICE_BINDING_SECRET;});
  const binding=createDeviceBinding({headers:{}},order);
  const reviewSession=session+'; advpro_device_id='+binding.cookie;
  assert.equal((await call('rate-order',{order_id:order,rating:5},session)).statusCode,403);
  await pg.query("update orders set device_bind_token_hash=$2,first_vault_unlock_at=now()-interval '25 hours' where id=$1",[order,binding.tokenHash]);
  assert.equal((await call('rate-order', { order_id: order, rating: 5 }, reviewSession)).statusCode, 200);
  assert.equal((await call('rate-order', { order_id: order, rating: 3 }, reviewSession)).statusCode, 409);
  assert.equal((await call('hub', {}, session)).body.total_points, 355);

  let writes = 0, releaseCoupon, enterCoupon, sallaMode = 'success', providerCoupon;
  const waiting = new Promise(resolve => { releaseCoupon = resolve; });
  const started = new Promise(resolve => { enterCoupon = resolve; });
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.includes('/coupons?keyword=')) {
      assert.equal(new URL(url).searchParams.get('keyword'), providerCoupon.code);
      return Response.json({ data: [providerCoupon] });
    }
    assert.equal(url, 'https://api.salla.dev/admin/v2/coupons');
    assert.equal(options.method, 'POST');
    const payload = JSON.parse(options.body);
    assert.equal(payload.amount, 10);
    assert.equal(payload.usage_limit, 1);
    assert.equal(payload.usage_limit_per_user, 1);
    assert.deepEqual(payload.include_customer_ids, [2345]);
    writes += 1;
    enterCoupon();
    await waiting;
    providerCoupon = { ...payload, id: 111 + writes };
    return sallaMode === 'timeout' ? Response.json({}, { status: 503 }) : Response.json({ data: providerCoupon });
  });
  const request = { request_id: randomUUID(), tier_id: 'tier-1' };
  assert.equal((await call('redeem-points', { ...request, tier_id: 'tier-2' }, session)).body.code, 'INSUFFICIENT');
  const redemption = call('redeem-points', request, session);
  await started;
  assert.equal((await call('redeem-points', { ...request, request_id: randomUUID() }, session)).body.code, 'BUSY');
  assert.equal((await call('redeem-points', request, session)).body.code, 'BUSY');
  releaseCoupon();
  const issued = await redemption;
  assert.equal(issued.statusCode, 200);
  assert.equal((await call('redeem-points', request, session)).body.coupon.coupon_code, issued.body.coupon.coupon_code);
  const account = (await call('hub', {}, session)).body;
  assert.equal(account.total_points, 105);
  assert.equal(account.coupons.length, 1);
  assert.equal(writes, 1);
  assert.equal((await call('redeem-points', { ...request, request_id: randomUUID() }, session)).body.code, 'INSUFFICIENT');
  assert.equal(await scalar("(select count(*)::integer from admin_notifications where source='loyalty')"), 1);

  await pg.query("select * from loyalty_revoke_salla_order('555','refunded')");
  await pg.query("select * from loyalty_revoke_salla_order('555','refunded')");
  assert.equal(await scalar('loyalty_balance($1)', [phone]), -200);
  assert.equal(await ingest('after-refund', '555', '22'), null);
  await pg.query("select * from loyalty_revoke_salla_order('new-order','cancelled')");
  assert.equal(await ingest('late-paid', 'new-order', '24'), null);
  assert.equal((await call('hub', { phone, order_number: '24' }, null, '192.0.2.2')).statusCode, 401);
  assert.equal((await call('hub', { phone, order_number: '24' }, null, '192.0.2.3')).statusCode, 401);
  assert.equal((await call('hub', { phone, order_number: '22' }, null, '192.0.2.4')).statusCode, 429);
  assert.equal(await scalar("loyalty_admin_adjust($1, 450, 'إضافة تجريبية', 'admin')", [manual.id]), 250);
  sallaMode = 'timeout';
  const retry = { request_id: randomUUID(), tier_id: 'tier-1' };
  assert.equal((await call('redeem-points', retry, session)).statusCode, 503);
  assert.equal(await scalar('loyalty_balance($1)', [phone]), 250);
  await pg.query("update loyalty_redemptions set claim_until=now()-interval '1 second' where id=$1", [retry.request_id]);
  assert.equal((await call('redeem-points', retry, session)).body.coupon.coupon_code, providerCoupon.code);
  assert.equal(writes, 2);
  assert.equal(await scalar('loyalty_balance($1)', [phone]), 0);

  const vipPhone = '966512345679';
  await pg.exec("update salla_product_mappings set loyalty_points=0 where salla_product_id='78'");
  const stages = [100, 100, 115, 115, 115, 125];
  const vipOrders = [];
  for (const [i, points] of stages.entries()) {
    const id = await ingest('vip-' + i, 'vip-' + i, '900' + i, vipPhone);
    vipOrders.push(id);
    await pg.query("update orders set status='delivered' where id=$1", [id]);
    const earned = await scalar("(select points_delta from customer_points_ledger where order_id=$1 and reason_type='ORDER_PURCHASE')", [id]);
    assert.equal(earned, points);
  }
  const vip = await scalar('loyalty_hub_details($1)', [vipPhone]);
  assert.deepEqual(vip.membership, { completed: 6, bonus_percent: 25 });
  const beforeMigration = await scalar('loyalty_balance($1)', [vipPhone]);
  await pg.exec(await readFile(new URL('20261219170000_five_points_per_item.sql', directory), 'utf8'));
  assert.equal(await scalar('loyalty_balance($1)', [vipPhone]), beforeMigration);
  const fixed = await ingest('fixed','fixed','9099',vipPhone);
  for (let i=0;i<2;i++) await pg.query("update orders set status='delivered' where id=$1",[fixed]);
  assert.equal(await scalar('loyalty_balance($1)', [vipPhone]),beforeMigration+15);
  await pg.query("select * from loyalty_revoke_salla_order('fixed','refunded')");
  assert.equal(await scalar('loyalty_balance($1)', [vipPhone]),beforeMigration);
  const startingBalance = await scalar('loyalty_balance($1)', [vipPhone]);
  const [{ rewarded: selfReferral }] = (await pg.query(
    'select * from reward_order_referral_secure($1,$2)', [vip.referral.code, vipOrders[5]])).rows;
  assert.equal(selfReferral, false);
  const friend = await ingest('friend-1', 'friend-1', '9010', '0512345680');
  const invite = { referral_code: vip.referral.code };
  assert.equal((await call('claim-referral', invite)).statusCode, 401);
  const friendLogin = await call('hub', { phone: '0512345680', order_number: '9010' }, null, '192.0.2.8');
  assert.equal(friendLogin.statusCode, 200);
  assert.ok(friend);
  for (const expected of [true, false]) {
    const claim = await call('claim-referral', invite, friendLogin.headers['Set-Cookie'].split(';')[0], '192.0.2.8');
    assert.equal(claim.statusCode, 200);
    assert.equal(claim.body.rewarded, expected);
  }
  assert.equal((await scalar('loyalty_hub_details($1)', [vipPhone])).referral.completed, 1);
  assert.equal(await scalar('loyalty_balance($1)', [vipPhone]), startingBalance + 50);
  await pg.query("select * from loyalty_revoke_salla_order('friend-1','refunded')");
  assert.equal(await scalar('loyalty_balance($1)', [vipPhone]), startingBalance);
  assert.equal((await scalar('loyalty_hub_details($1)', [vipPhone])).referral.completed, 0);

  await pg.query(`insert into compensation_requests(order_id,reason,review_mode,status)
    values ($1,'account_not_working','auto_approved','submitted'),($2,'account_not_working','auto_approved','submitted')`, [manual.id,vipOrders[5]]);
  const [{ reason }] = (await pg.query(`select result.* from compensation_requests r
    cross join lateral auto_replace_order_account(r.id) result where r.order_id=$1`, [manual.id])).rows;
  // Run the cutoff migration against a populated ledger, including an old undelivered order.
  const prior = await ingest('prior','prior','9190',vipPhone);
  const saved = await scalar('loyalty_balance($1)', [vipPhone]);
  await pg.exec(await readFile(new URL('20261219175102_new_purchase_cutoff.sql', directory), 'utf8'));
  await pg.exec(postCutoffIngest);
  await pg.query("update orders set status='delivered' where id=$1",[prior]);
  assert.equal(await scalar('loyalty_balance($1)', [vipPhone]),saved);
  const dated = (event, number, when, paid = true) => scalar(
    "loyalty_ingest_salla_order($1,'merchant','Fixture',$2,$2,'2345','Test',$3,'Test','crunchyroll',90,true,90,null,$4::jsonb)",
    [event, number, vipPhone, JSON.stringify([{id:'78',quantity:2,ordered_at:when,payment_confirmed:paid},{id:'90',quantity:1,ordered_at:when}])]);
  for (const [number, time, expected] of [
    ['9191','2026-12-19T13:51:01Z',0],
    ['9192',null,0],
    ['9193','2026-12-19T16:51:02+03:00',15],
    ['9194','2026-12-19T13:52:00Z',15],
  ]) {
    const id = await dated('first-'+number,number,time);
    await pg.query("update orders set created_at='2026-12-19T14:00:00Z',status='delivered' where id=$1",[id]);
    assert.equal(await scalar('loyalty_balance($1)', [vipPhone]),saved, 'payment and internal delivery alone are insufficient');
    await pg.query("update orders set salla_status='تم التنفيذ' where id=$1",[id]);
    await dated('repeat-'+number,number,time);
    await pg.query("update orders set status='delivered' where id=$1",[id]);
    assert.equal(await scalar('loyalty_balance($1)', [vipPhone]), saved+expected);
    if (time === null) {
      await dated('recovered-'+number,number,'2026-12-19T13:52:00Z');
      assert.equal(await scalar('loyalty_balance($1)', [vipPhone]),saved+15);
    }
    await pg.query("select * from loyalty_revoke_salla_order($1,'refunded')",[number]);
    assert.equal(await scalar('loyalty_balance($1)', [vipPhone]),saved);
  }
  const restored = await scalar("record_salla_order_snapshot('merchant','9196','9196','pending',$1,'Test','crunchyroll','crunchyroll')",
    [{order_created_at:'2026-12-19T13:52:00Z'}]);
  await pg.query("update orders set created_at='2026-12-19T14:00:00Z' where id=$1",[restored]);
  await dated('paid-no-date','9196',null);
  assert.equal(await scalar('loyalty_balance($1)',[vipPhone]),saved);
  await scalar("record_salla_order_snapshot('merchant','9196','9196','completed','{}','Test','crunchyroll','crunchyroll')");
  assert.equal(await scalar('loyalty_balance($1)',[vipPhone]),saved+15);
  await pg.query("select * from loyalty_revoke_salla_order('9196','refunded')");
  assert.equal(await scalar('loyalty_balance($1)',[vipPhone]),saved);
  const completed = await dated('complete-first','9195','2026-12-19T13:55:00Z',false);
  await pg.query("update orders set created_at='2026-12-19T14:00:00Z', salla_status='completed' where id=$1",[completed]);
  assert.equal(await scalar('loyalty_balance($1)',[vipPhone]),saved);
  await pg.query("update orders set salla_status='paid' where id=$1",[completed]);
  await dated('paid-second','9195',null);
  assert.equal(await scalar('loyalty_balance($1)',[vipPhone]),saved+15);
  await pg.query("update orders set salla_status='delivered' where id=$1",[completed]);
  assert.equal(await scalar('loyalty_balance($1)',[vipPhone]),saved+15);
  assert.equal(reason, 'platinum_priority');
  await pg.query("update orders set created_at='2026-12-03' where id=$1",[prior]);
  await pg.query("insert into customer_points_ledger(customer_phone,order_id,points_delta,reason_type,reason_ar) values ($1,$2,50,'ORDER_PURCHASE','old')",['966500001234',prior]);
  const archive = await readFile(new URL('20261219190000_archive_prelaunch_points.sql',directory),'utf8');
  await pg.exec(archive);
  await pg.exec(archive);
  await pg.query("insert into customer_points_ledger(customer_phone,order_id,points_delta,reason_type,reason_ar) values ($1,$2,50,'ORDER_REVIEW','old')",['966500001234',prior]);
  assert.equal(await scalar('loyalty_balance($1)',['966500001234']),0);
  assert.equal(await scalar("(select count(*) from loyalty_prelaunch_archive where customer_phone='966500001234')"),1);
  assert.equal(await scalar("(select sum(points_delta) from customer_points_ledger where order_id=$1)",[completed]),15);
  const fresh = await dated('fresh-after-reset','9199','2026-12-19T14:01:00Z');
  await pg.query("update orders set created_at='2026-12-19T14:02:00Z',salla_status='completed' where id=$1",[fresh]);
  await dated('fresh-repeat','9199','2026-12-19T14:01:00Z');
  assert.equal(await scalar("(select sum(points_delta) from customer_points_ledger where order_id=$1)",[fresh]),15);
});

test('an active warranty with no strikes qualifies, two violations disqualify and a used transfer requires review', () => {
  const order = { payment_status: 'paid', status: 'active', has_warranty: true, expires_at: '2026-12-30', warranty_expires_at: '2026-12-30' };
  const now = Date.parse('2026-11-29');
  assert.equal(compensationEligibility([order], 0, now).status, 'eligible');
  assert.equal(compensationEligibility([order], 2, now).status, 'ineligible');
  assert.equal(compensationEligibility([{ ...order, customer_device_resets_used: 1 }], 0, now).status, 'review_required');
});

test('Salla product descriptions keep one points block and preserve other markup', async context => {
  const original = '<p>وصف المنتج الأصلي</p><div>محتوى المتجر</div>';
  let description = original, puts = 0;
  const token = process.env.SALLA_ACCESS_TOKEN;
  process.env.SALLA_ACCESS_TOKEN = 'fixture-only';
  context.after(() => {
    if (token === undefined) delete process.env.SALLA_ACCESS_TOKEN;
    else process.env.SALLA_ACCESS_TOKEN = token;
  });
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.salla.dev/admin/v2/products/78');
    if (options.method === 'PUT') {
      puts++;
      description = JSON.parse(options.body).description;
      return Response.json({ success: true });
    }
    return Response.json({ data: { description } });
  });
  assert.equal(await syncProductLoyaltyPointsToSalla('78', 150), true);
  assert.match(description, /150 نقطة ولاء/);
  assert.equal(await syncProductLoyaltyPointsToSalla('78', 150), false);
  assert.equal(await syncProductLoyaltyPointsToSalla('78', 180), true);
  assert.match(description, /180 نقطة ولاء/);
  assert.equal(description.match(/data-advpro-points="true"/g).length, 1);
  assert.ok(description.startsWith(original));
  assert.equal(await syncProductLoyaltyPointsToSalla('78', 0), true);
  assert.equal(description, original);
  assert.equal(puts, 3);
});
