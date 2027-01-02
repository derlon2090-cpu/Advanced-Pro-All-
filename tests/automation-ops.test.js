import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { buildSallaCouponPayload } from '../lib/salla-referral-coupons.js';
import { syncLateSallaOrders } from '../lib/salla-late-orders.js';
import { createHmac } from 'node:crypto';
import { dailyDigest, emailRadarHeartbeat } from '../lib/cron-handlers.js';
import { acceptScheduledPoll, orderRevision, pollFailure, pollSallaOrders } from '../lib/salla-poll.js';
import { sallaOrderError } from '../lib/lookup-diagnostics.js';
import { subscriptionDays, termDates } from '../lib/salla-term.js';
import { describeDevice, subscriptionLabel } from '../lib/customer-security-log.js';

test('Salla terms use the product name then duration options, never arbitrary email or warranty text',()=>{
  const name='اشتراك جيمني برو | على ايميلك | Gemini Pro';
  assert.equal(subscriptionDays({name}),null);
  assert.equal(subscriptionDays({name:name+' شهر'}),30);
  assert.equal(subscriptionDays({name,options:[{name:'الضمان',value:'30 يوم'},{name:'اختر المدة',value:{name:'٣ أشهر'}}]}),90);
  assert.equal(subscriptionDays({name:'شهرين',options:[{value:'3 months'}]}),60);
  assert.equal(subscriptionDays({name:'12 months'}),365);
  assert.equal(termDates('2026-12-11T08:00:00Z',null,30),null);
  const dates=termDates({date:'2026-12-11 11:00:00',timezone:'Asia/Riyadh'},30,30);
  assert.equal(dates.starts_at,'2026-12-11T08:00:00.000Z');
  assert.equal(dates.expires_at,'2027-01-10T08:00:00.000Z');
  assert.equal(dates.warranty_expires_at,dates.expires_at);
  assert.equal(termDates(dates.starts_at,30,0).warranty_expires_at,null);
});

test('email subscription label does not imply account privileges or device verification',()=>{
  const order={product_name:'جيمني برو | على إيميلك',account_mode:'shared',trusted_device:{fingerprintId:'#1234…'}};
  assert.equal(subscriptionLabel(order),'على إيميلك - خاص');
  assert.equal(order.account_mode,'shared');
  const local=describeDevice(order,{userAgent:'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Version/18.0 Safari/605.1'});
  assert.equal(local.browser,'Safari');
  assert.equal(local.category,'mobile');
  assert.equal(local.verified,false);
  assert.notEqual(local.id,'#1234…');
  assert.equal(describeDevice({...order,device_verified:true}).id,'#1234…');
});

test('order API network rejection is distinct from other 401s without echoing the caller address',async ()=>{
  for (const [message,reason] of [
    ["Your IP address (192.0.2.1) isn't in the current App's IP whitelist!",'SALLA_IP_BLOCKED'],
    ['Unauthorized','SALLA_API_UNAUTHORIZED'],
  ]) {
    const context={};
    const error=await sallaOrderError(Response.json({error:{message}},{status:401}),context);
    assert.equal(error.status,401);
    assert.deepEqual(context,{reason});
    assert.equal(error.message,'Salla order list failed');
  }
});

test('scheduled reconciliation requires a POST and a confirmed one-time ticket',async t=>{
  let calls=0;
  const headers={'x-salla-poll-ticket':'36f98115-432b-42db-aa43-bb5f7624d977'};
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    assert.match(url,/rpc\/accept_salla_poll$/);
    assert.equal(JSON.parse(options.body).p_ticket,headers['x-salla-poll-ticket']);
    return Response.json(++calls===1);
  });
  assert.equal(await acceptScheduledPoll({method:'GET',headers}),false);
  assert.equal(await acceptScheduledPoll({method:'POST',headers:{}}),false);
  assert.equal(await acceptScheduledPoll({method:'POST',headers}),true);
  assert.equal(await acceptScheduledPoll({method:'POST',headers}),false);
  assert.equal(calls,2);
});

test('Salla intake distinguishes permanent failure from a short outage',()=>{
  for(const status of [undefined,400,401,403,404,422])assert.equal(pollFailure('items',status),'items');
  for(const status of [408,429,500,502,503,504])assert.equal(pollFailure('order',status),'transient_order');
});

test('poll checks newest and backfill pages, merges address and maps historical items without delivery',async t=>{
  for (const [key,value] of Object.entries({SUPABASE_URL:'https://db.example',SUPABASE_SERVICE_ROLE_KEY:'test',
    SALLA_MERCHANT_ID:'99',SALLA_WEBHOOK_SECRET:'test',SALLA_ACCESS_TOKEN:'access'})) {
    const before=process.env[key]; process.env[key]=value;
    t.after(()=>before===undefined?delete process.env[key]:process.env[key]=before);
  }
  const pages=[],snapshots=[],unexpected=[],reviewChecks=[];
  const start='2026-12-17T12:00:00Z';
  let released=false,marked=false,term,mixed=false;
  const outcomes=[];
  t.mock.method(globalThis,'fetch',async (input,options={})=>{
    const url=new URL(input), path=url.pathname;
    const body=options.body && JSON.parse(options.body);
    if(path.endsWith('/feedbacks')) return Response.json({data:[]});
    if(path.endsWith('/admin_notifications') && url.searchParams.get('severity')==='eq.info')return Response.json([]);
    if(path.endsWith('/admin_notifications') && body?.source==='salla_review_status') {
      reviewChecks.push(body.severity);
      return new Response(null,{status:204});
    }
    if(path.endsWith('/claim_salla_poll')) return Response.json([{started_at:start,next_page:2,lease:'test'}]);
    if(url.hostname==='api.salla.dev' && path.endsWith('/orders')) {
      const page=Number(url.searchParams.get('page'));
      pages.push(page);
      return Response.json({pagination:{totalPages:3},data:page===1?(mixed?[{id:42,date:'invalid'}]:[{id:2,date:'2026-12-09T00:00:00Z'}]):[{id:3,date:'2026-12-14T12:00:00Z'}]});
    }
    if(path.endsWith('/queue_salla_poll')) {
      assert.deepEqual(body.p_rows.map(row=>row.id),['3']);
      assert.equal(body.p_next,3);
      return Response.json((mixed?['4','5','3']:['3']).map(order_id=>({order_id,...body.p_rows[0]})));
    }
    if(path.endsWith('/orders/4'))return new Response(null,{status:404});
    if(path.endsWith('/orders/5'))return new Response(null,{status:503});
    if(path.endsWith('/orders/3'))return Response.json({data:{id:3,reference_id:33,status:{slug:'completed'},payment_status:'paid',customer:{address:{city:'Riyadh'}}}});
    if(path.endsWith('/shipments'))return Response.json({data:[{order_id:3,ship_to:{street:'Fixture'}}]});
    if(path.endsWith('/orders/items'))return Response.json({data:[{name:'Direct'},{product:{id:7,name:'Subscription'},options:[{name:'المدة',value:{name:'3 أشهر'}}]}]});
    if(path.endsWith('/orders') && options.method==='PATCH'){
      assert.equal(url.searchParams.get('expires_at'),'is.null');
      assert.equal(url.searchParams.get('payment_status'),'eq.pending');
      term=body;return Response.json([]);
    }
    if(path.endsWith('/salla_product_mappings'))return Response.json([{service_type:'crunchyroll',portal_type:'crunchyroll'}]);
    if(path.endsWith('/processed_webhook_events'))return Response.json([]);
    if(path.endsWith('/record_salla_order_snapshot')) {snapshots.push(body);return Response.json('saved');}
    if(path.endsWith('/finish_salla_poll')) {
      outcomes.push([body.p_order_id,body.p_failure]);
      marked=body.p_failure===null && body.p_lease==='test' && body.p_order_id==='3' && !!body.p_revision;
      return Response.json(true);
    }
    if(path.endsWith('/salla_poll_state')) {released=body.lease===null;return Response.json([]);}
    unexpected.push(path);
    throw new Error('Unexpected request');
  });
  assert.deepEqual(await pollSallaOrders(),{checked:1,assigned:0,failed:0});
  assert.deepEqual(reviewChecks,['success']);
  assert.deepEqual(pages,[1,2]);
  assert.deepEqual(unexpected,[]);
  assert.equal(snapshots[0].p_portal,'crunchyroll');
  assert.deepEqual(snapshots[0].p_customer,{city:'Riyadh',street:'Fixture',order_created_at:'2026-12-14T12:00:00.000Z'});
  assert.equal(term.starts_at,'2026-12-14T12:00:00.000Z');
  assert.equal(term.duration_days,90);
  assert.equal(term.warranty_expires_at,term.expires_at);
  assert.ok(released && marked);
  mixed=true;outcomes.length=0;released=false;
  const errors=[];
  assert.deepEqual(await pollSallaOrders((_,reason)=>errors.push(reason)),{checked:3,assigned:0,failed:3});
  assert.deepEqual(outcomes,[['4','order'],['5','transient_order'],['3',null]]);
  assert.ok(errors.includes('INVALID_ORDER_METADATA'));
  assert.equal(snapshots.length,2);
  assert.ok(released && marked);
  assert.deepEqual(unexpected,[]);
});

test('backfill ignores rotating URLs and relative times but notices actual edits',()=>{
  const base={id:42,date:'2026-12-15T12:00:00Z',status:{slug:'pending'},items:[{id:4,quantity:1}],shipping_address:{street:'A'}};
  const rev=extra=>orderRevision({...base,...extra},Date.parse('2026-12-17')).revision;
  assert.equal(rev({urls:{customer:'one'},time_ago:1}),rev({urls:{customer:'two'},time_ago:2}));
  for(const change of [{status:{slug:'paid'}},{items:[{id:4,quantity:2}]},{shipping_address:{street:'B'}},{updated_at:'2026-12-16'}])
    assert.notEqual(rev(change),rev({}));
});

test('Salla history starts exactly seven days before first poll in Riyadh',()=>{
  const start=Date.parse('2026-12-17T12:00:00+03:00');
  const row={id:42,date:{date:'2026-12-10 11:59:59.000000',timezone:'Asia/Riyadh'}};
  assert.equal(orderRevision(row,start),null);
  row.date.date='2026-12-10 12:00:00.000000';
  assert.equal(orderRevision(row,start).created_at,'2026-12-10T09:00:00.000Z');
  assert.throws(()=>orderRevision({id:42},start));
});

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

test('Salla referral coupon is single-use and expires on the configured date', () => {
  const payload = buildSallaCouponPayload({ code: 'ADVPRO-22-9X4A', type: 'percentage', amount: 25, expiryDays: 14 });
  assert.equal(payload.code, 'ADVPRO-22-9X4A');
  assert.equal(payload.usage_limit, 1);
  assert.equal(payload.usage_limit_per_user, 1);
  assert.equal(payload.type, 'percentage');
  assert.equal(payload.amount, 25);
  assert.equal(payload.free_shipping, false);
  assert.equal(payload.exclude_sale_products, false);
  assert.ok(new Date(payload.expiry_date) > new Date(payload.start_date));
});

test('referral migration blocks self-referral and issues a new milestone every target cycle', async () => {
  const migration = await read('supabase/migrations/030_automation_coupons_inventory_kpis.sql');
  assert.match(migration, /self_referral_blocked/);
  assert.match(migration, /customer_phone/);
  assert.match(migration, /customer_email/);
  assert.match(migration, /locked_device_fingerprint_hash/);
  assert.match(migration, /last_lookup_ip_hash/);
  assert.match(migration, /mod\(v_count,v_target\)=0/);
  assert.doesNotMatch(migration, /expires_at\s*=\s*expires_at\s*\+/);
});

test('paid Salla events provision instantly and send service-specific onboarding', async () => {
  const webhook = await read('api/webhooks/salla.js');
  assert.match(webhook, /order\.payment\.updated/);
  assert.match(webhook, /assign_order_to_available_account/);
  assert.match(webhook, /auto_provisioned_at/);
  assert.match(webhook, /sendOnboardingEmail/);
  assert.match(webhook, /servicePortalUrl/);
});

test('late Salla sync verifies paid orders and reuses signed idempotent webhook ingestion', async () => {
  const previous=process.env.SALLA_WEBHOOK_SECRET;
  process.env.SALLA_WEBHOOK_SECRET='test-secret';
  const calls=[];
  const fetcher=async url=>Response.json(url.endsWith('/orders?per_page=10&page=1') ? { data:[{id:42}] } : { data:{ id:42, payment_status:'paid', updated_at:'2026-12-11' } });
  const webhook=async (request,response)=>{
    const raw=Buffer.from(request.body);
    assert.equal(request.headers['x-salla-signature'],createHmac('sha256','test-secret').update(raw).digest('hex'));
    assert.match(request.headers['x-salla-event-id'],/^reconcile:[a-f0-9]{64}$/);
    calls.push(JSON.parse(raw.toString()));
    return response.status(200).json({ accepted:true, assigned:true });
  };
  try {
    const result=await syncLateSallaOrders({ accessToken:'token', merchantId:'merchant', fetcher, webhook });
    assert.equal(result.assigned,1);
    assert.equal(result.nextPage,null);
    assert.equal(calls[0].event,'order.updated');
    assert.equal(calls[0].merchant.id,'merchant');
  } finally { if(previous===undefined)delete process.env.SALLA_WEBHOOK_SECRET;else process.env.SALLA_WEBHOOK_SECRET=previous; }
});

test('inventory health cron is protected, quarantines failures and feeds the admin bell daily', async () => {
  const [cron, config] = await Promise.all([read('lib/cron-handlers.js'), read('vercel.json')]);
  assert.match(cron, /inventoryHealth/);
  assert.match(cron, /operational_status:quarantine\?'quarantined':'available'/);
  assert.match(cron, /admin_notifications/);
  assert.match(cron, /emailRadarHeartbeat/);
  assert.doesNotMatch(cron,/pingImapAccount|syncAccountImapIfDue|imap_app_password_enc|new ImapFlow/);
  assert.match(cron, /dashboardNotification/);
  assert.doesNotMatch(cron, /sendTelegramAlert/);
  const vercel = JSON.parse(config);
  assert.ok(vercel.crons.some(item => item.path === '/api/cron/inventory-health' && item.schedule === '0 10 * * *'));
});

test('background radar never connects to idle or paused accounts and never rewrites their health',async t=>{
  for (const [key,value] of Object.entries({SUPABASE_URL:'https://db.test',SUPABASE_SERVICE_ROLE_KEY:'db-key',CRON_SECRET:'cron-test'})){
    const old=process.env[key];process.env[key]=value;
    t.after(()=>old===undefined?delete process.env[key]:process.env[key]=old);
  }
  const calls=[];
  t.mock.method(globalThis,'fetch',async(url,options={})=>{
    calls.push([url,options.method]);
    if(url.includes('network-status'))return new Response(null,{status:204,headers:{'x-advpro-network-edge':'cloudflare'}});
    if(url.includes('email_accounts'))return Response.json([
      {operational_status:'available',imap_fail_count:0,health_checked_at:'2026-01-01T01:00:00Z'},
      {operational_status:'quarantined',last_imap_error:'auth_failed',imap_fail_count:2939}
    ]);
    return Response.json([]);
  });
  const reply={status(n){this.code=n;return this},setHeader(){return this},json(body){this.body=body;return this}};
  await emailRadarHeartbeat({method:'GET',headers:{authorization:'Bearer cron-test'}},reply);
  assert.equal(reply.code,200);
  assert.deepEqual(reply.body,{ok:true,checked:2,paused:1,connections:0,dashboardNotification:false});
  assert.equal(calls.some(([url,m])=>m==='PATCH'||url.includes('admin_notifications')),false);
  for(const [url] of calls)assert.doesNotMatch(new URL(url).searchParams.get('select')||'',/password|encrypted_connection/);
  assert.match(await read('cloudflare/wrangler.toml'),/\*\/30 \* \* \* \*/);
});

test('scheduled radar alert and executive digest are saved only in the admin dashboard', async () => {
  const originalFetch = globalThis.fetch;
  const previous = Object.fromEntries(['NEXT_PUBLIC_SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'INBOUND_EMAIL_WEBHOOK_SECRET'].map(key => [key, process.env[key]]));
  const writes = [];
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';
  process.env.INBOUND_EMAIL_WEBHOOK_SECRET = 'test-inbound-secret';
  globalThis.fetch = async (url, options = {}) => {
    assert.match(String(url), /^https:\/\/example\.supabase\.co\/rest\/v1\//);
    if (options.method === 'POST') {
      if(String(url).endsWith('/rpc/purge_expired_otp'))return new Response(null,{status:204});
      writes.push(JSON.parse(options.body));
      return new Response(null, { status: 201 });
    }
    return Response.json([]);
  };
  const response = () => ({ status(code) { this.code = code; return this; }, setHeader() { return this; }, json(body) { this.body = body; return this; } });
  try {
    const request = job => ({ method: 'GET', query: { job }, headers: { 'x-inbound-secret': 'test-inbound-secret' } });
    const heartbeat = await emailRadarHeartbeat(request('email-radar-heartbeat'), response());
    assert.equal(heartbeat.code, 503);
    assert.equal(heartbeat.body.dashboardNotification, true);
    assert.equal(writes[0].source, 'email-radar-heartbeat');
    const digest = await dailyDigest(request('daily-digest'), response());
    assert.equal(digest.code, 200);
    assert.equal(digest.body.dashboardNotification, true);
    const digestNotification = writes.find(item => item.source === 'daily-digest');
    assert.ok(digestNotification);
    assert.match(digestNotification.message, /الطلبات الجديدة: 0/);
    assert.match(digestNotification.message, /المقاعد التي تنتهي خلال 48 ساعة: 0/);
    assert.match(digestNotification.message, /المحاولات المشبوهة المحجوبة: 0/);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('device mismatch is recorded without an automatic cooldown while enumeration remains guarded', async () => {
  const [migration, fairPolicy, verifier, chatgpt, crunchyroll, compensation] = await Promise.all([
    read('supabase/migrations/032_security_cooldown_enumeration_health.sql'),
    read('supabase/migrations/041_fair_device_and_enumeration_policy.sql'),
    read('lib/verify-device-api.js'), read('api/public/chatgpt.js'),
    read('api/public/crunchyroll.js'), read('api/public/compensate.js'),
  ]);
  assert.match(migration, /cooldown_until/);
  assert.match(migration, /interval '12 hours'/);
  assert.match(migration, /record_order_security_strike/);
  assert.match(migration, /admin_unlock_order_cooldown/);
  assert.match(verifier, /bindingError\(response, order, 'DEVICE_MISMATCH',/);
  assert.match(fairPolicy, /DEVICE_MISMATCH','ORDER_ENUMERATION_ATTACK/);
  assert.match(fairPolicy, /v_reset_used < 1/);
  assert.doesNotMatch(chatgpt, /strikeAndRespond/);
  assert.doesNotMatch(crunchyroll, /strikeAndRespond/);
  assert.doesNotMatch(compensation, /registerSecurityStrike/);
  assert.match(compensation, /duplicateEvidence/);
});

test('enumeration shield blocks only after more than ten guesses inside five minutes', async () => {
  const [migration, guard, home, anime, gpt] = await Promise.all([
    read('supabase/migrations/041_fair_device_and_enumeration_policy.sql'),
    read('lib/order-enumeration.js'), read('ui/single-order-home.html'),
    read('api/public/crunchyroll.js'), read('api/public/chatgpt.js'),
  ]);
  assert.match(migration, /interval '5 minutes'/);
  assert.match(migration, /v_count > 10/);
  assert.match(migration, /v_count <= 10/);
  assert.match(migration, /interval '30 minutes'/);
  assert.match(guard, /check_order_enumeration_limit/);
  assert.match(guard, /lookupAnchor/);
  assert.match(home, /ap_lookup_anchor/);
  assert.match(anime, /enforceOrderEnumeration/);
  assert.match(gpt, /enforceOrderEnumeration/);
});

test('admin system health uses the internal bell and renewal checkout becomes urgent at 48 hours', async () => {
  const [adminApi, dashboard, tracking] = await Promise.all([
    read('api/admin/operations.js'), read('ui/admin-dashboard.html'), read('ui/order-track.html'),
  ]);
  assert.match(adminApi, /test_system_health/);
  assert.match(adminApi, /manual-health-check/);
  assert.match(dashboard, /حالة الأنظمة الحيّة/);
  assert.match(dashboard, /جرس لوحة الإدارة/);
  assert.doesNotMatch(dashboard, /Telegram Bot|بوت تنبيهات تيليجرام/);
  assert.match(tracking, /renewalUrgent/);
  assert.match(tracking, /جدّد نفس ملفك/);
});
