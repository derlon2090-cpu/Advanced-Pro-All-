import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { handleCustomerDossiers } from '../lib/customer-dossier-api.js';

const root=new URL('../',import.meta.url);
const text=path=>readFile(new URL(path,root),'utf8');
const result=(body,ok=true)=>({ok,json:async()=>body});
const response=()=>({statusCode:200,headers:{},body:null,status(code){this.statusCode=code;return this},setHeader(key,value){this.headers[key]=value;return this},json(value){this.body=value;return this},send(value){this.body=value;return this}});

test('evidence migration is append-only, captures all sources and alerts on documented risk',async()=>{
  const sql=await text('supabase/migrations/037_customer_evidence_and_deep_hardening.sql');
  assert.match(sql,/create table if not exists public\.customer_evidence_logs/i);
  assert.match(sql,/before update or delete on public\.customer_evidence_logs/i);
  for(const source of ['device_access_events','portal_activity_events','audit_logs','compensation_requests'])assert.match(sql,new RegExp(`after insert on public\\.${source}`,'i'));
  assert.match(sql,/v_count>=2 or new\.event_type='STRIKE_COOLDOWN'/);
  assert.match(sql,/action_tab,action_ref_id[\s\S]*'dossiers'/);
});

test('dossier detail merges ticket evidence and returns a server SHA-256 reference',async()=>{
  const order={id:'11111111-1111-4111-8111-111111111111',order_number:'9001',product_name:'Crunchyroll',service_type:'crunchyroll',status:'delivered',starts_at:'2026-01-01T00:00:00Z',expires_at:'2026-02-01T00:00:00Z',acknowledged_at:'2026-01-01T00:01:00Z',customer_phone:'0500000000',locked_device_name:'iPhone',free_resets_remaining:1,customers:{name:'عميل اختبار'},account_assignments:{email_accounts:{account_mode:'shared'}}};
  const logs=[{id:1,event_type:'CONSENT_SEALED',event_title_ar:'إقرار وموافقة العميل على شروط الاستخدام',event_details_ar:'تمت الموافقة',device_info:{},is_violation:false,created_at:'2026-01-01T00:01:00Z'}];
  const tickets=[{id:'22222222-2222-4222-8222-222222222222',reason:'account_not_working',customer_note:'صورة مرفقة',status:'submitted',evidence_image_url:'https://example.com/evidence.png',evidence_image_hash:'abc',created_at:'2026-01-02T00:00:00Z'}];
  const db=async path=>path.startsWith('orders?')?result([order]):path.startsWith('customer_evidence_logs?')?result(logs.map(item=>({...item,order_id:order.id}))):path.startsWith('compensation_requests?')?result(tickets.map(item=>({...item,order_id:order.id}))):result([]);
  const res=response();
  await handleCustomerDossiers({method:'GET',query:{orderId:order.id}},res,db);
  assert.equal(res.statusCode,200);
  assert.match(res.body.reference,/^ADV-[A-F0-9]{16}$/);
  assert.match(res.body.verification_hash,/^[a-f0-9]{64}$/);
  assert.equal(res.body.tickets[0].evidence_image_hash,'abc');
  assert.match(res.body.official_text,/إقرار وموافقة العميل/);
  assert.match(res.body.official_text,/SHA-256/);
});

test('deep hardening includes atomic capacity, webhook idempotency, refund release and 8-second protection',async()=>{
  const [migration,assignment,salla,imap,chatgpt,crunchy]=await Promise.all([
    text('supabase/migrations/037_customer_evidence_and_deep_hardening.sql'),text('supabase/migrations/035_operational_retention_and_portal_maintenance.sql'),text('api/webhooks/salla.js'),text('lib/inventory-health.js'),text('api/public/chatgpt.js'),text('api/public/crunchyroll.js')
  ]);
  assert.match(assignment,/for update of ea skip locked/i);
  assert.match(migration,/primary key\(provider,event_id\)/i);
  assert.match(migration,/update public\.account_assignments set released_at=now\(\)/i);
  assert.match(salla,/processed_webhook_events/);
  assert.match(salla,/revoke_salla_order/);
  assert.match(imap,/Promise\.race\([\s\S]*deadline\s*=\s*setTimeout\([\s\S]*socket\.destroy\(\)[\s\S]*reject\(new Error\('timeout'\)\)[\s\S]*?,\s*8000\)/);
  assert.match(imap,/8000/);
  assert.match(chatgpt,/_route === 'totp'[\s\S]*scope:'chatgpt_totp', limit:1, windowSeconds:8/);
  assert.match(await text('supabase/migrations/20261220183000_otp_gate.sql'),/t\+interval '300 seconds'/);
  assert.match(chatgpt,/PORTAL_HOST_MISMATCH/);
  assert.match(crunchy,/PORTAL_HOST_MISMATCH/);
});

test('order strikes, audit details and legacy counters agree in the dossier list and detail', async t => {
  const { PGlite } = await import('@electric-sql/pglite');
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.exec(
    "create role anon; create role authenticated; create role service_role;" +
    "create table customers(id uuid primary key, name text);" +
    "create table orders(id uuid primary key, order_number text, customer_id uuid, customer_phone text, customer_email text, service_type text, product_name text, status text, payment_status text, security_strikes int default 0, locked_device_name text, locked_os_name text, locked_browser_family text, registered_country_code text, acknowledged_at timestamptz, acknowledged_ip text, updated_at timestamptz default now());" +
    "create table audit_logs(id bigint generated always as identity primary key, actor_type text, action text, entity_type text, entity_id uuid, metadata jsonb default '{}', created_at timestamptz default now());" +
    "create table admin_notifications(dedupe_key text primary key, category text, severity text, title text, message text, source text, entity_type text, entity_id uuid, action_tab text, action_ref_id text, is_read boolean, read_at timestamptz, updated_at timestamptz);" +
    "create table device_access_events(id uuid primary key, order_id uuid, decision text, device_name text, physical_core_hash text, browser_dna_hash text, confidence numeric, city_name text, country_code text, occurred_at timestamptz default now());" +
    "create table portal_activity_events(id int, order_id uuid, activity_type text, physical_core_hash text, occurred_at timestamptz);" +
    "create table compensation_requests(id uuid primary key, order_id uuid, reason text, customer_note text, status text, evidence_image_url text, evidence_image_hash text, created_at timestamptz default now());" +
    "create table order_verification_bursts(order_id uuid primary key, cooldown_until timestamptz);"
  );
  const base = await text('supabase/migrations/037_customer_evidence_and_deep_hardening.sql');
  await pg.exec(base.split('create table if not exists public.processed_webhook_events')[0]);
  const current = '11111111-1111-4111-8111-111111111111';
  const legacy = '22222222-2222-4222-8222-222222222222';
  const access = '33333333-3333-4333-8333-333333333333';
  const direct = '44444444-4444-4444-8444-444444444444';
  await pg.query("insert into orders(id,order_number,service_type,product_name,locked_os_name,locked_browser_family,security_strikes) values ($1,'100','crunchyroll','Google Gemini','Windows','Chrome',0),($2,'200','chatgpt','ChatGPT',null,null,1),($3,'300','chatgpt','ChatGPT',null,null,0)", [current,legacy,direct]);
  await pg.query("insert into audit_logs(actor_type,action,entity_type,entity_id) values ('admin','security_cooldown_unlocked','order',$1)",[legacy]);
  await pg.exec("create type service_category_enum as enum ('crunchyroll','chatgpt'); alter table orders alter column service_type type service_category_enum using service_type::service_category_enum;");
  await pg.exec(await text('supabase/migrations/20261129000500_unified_order_evidence.sql'));

  const query = async (path) => {
    const url = new URL(path, 'https://example.test');
    const table = url.pathname.slice(1);
    const tables = { orders:'orders', customer_evidence_logs:'customer_evidence_logs', audit_logs:'audit_logs', compensation_requests:'compensation_requests' };
    assert.ok(tables[table]);
    // The endpoint defines the filters. Select fixture columns directly to model
    // the same PostgREST responses while exercising the real database triggers.
    const number = url.searchParams.get('order_number');
    const id = url.searchParams.get('id');
    if(table==='orders'&&(number||id)) {
      return result((await pg.query('select * from orders where '+(number?'order_number':'id')+'=$1',[(number||id).slice(3)])).rows);
    }
    return result((await pg.query('select * from ' + tables[table] + (table==='orders'?'':' order by created_at,id'))).rows.map(row=>{
      if(row.created_at)row.created_at=new Date(row.created_at).toISOString();
      return row;
    }));
  };
  async function get(queryParams) {
    const res=response();
    await handleCustomerDossiers({method:'GET',query:queryParams},res,query);
    assert.equal(res.statusCode,200,res.body?.message);
    return res.body;
  }

  assert.equal((await get({orderId:current})).risk.level,'healthy');
  const previous=await get({orderNumber:'200'});
  assert.equal(previous.violation_count,1);
  assert.equal(previous.risk.level,'watch');
  assert.ok(previous.logs.some(event=>event.event_type==='ORDER_STRIKE_RECONCILED'&&event.is_violation));
  assert.ok(previous.logs.some(event=>event.event_type==='SECURITY_COOLDOWN_UNLOCKED'&&!event.is_violation));
  assert.equal((await pg.query("select count(*)::int as count from customer_evidence_logs where order_id=$1 and event_type='ORDER_STRIKE_RECONCILED'", [legacy])).rows[0].count,1);

  await pg.query("insert into device_access_events(id,order_id,decision,device_name,country_code,ip_address) values ($1,$2,'blocked_strict_hardware','Windows / Chrome','SA','203.0.113.5')",[access,current]);
  await pg.transaction(async trx => {
    await trx.query("update orders set security_strikes=security_strikes+1 where id=$1",[current]);
    await trx.query("insert into audit_logs(actor_type,action,entity_type,entity_id,metadata) values ('system','auto_security_strike','order',$1,jsonb_build_object('reason','DEVICE_MISMATCH','strike',1,'device_access_event_id',$2::text))",[current,access]);
  });

  const first=await get({order_number:'100'});
  assert.equal(first.violation_count,1);
  assert.equal(first.risk.level,'watch');
  assert.match(first.official_text,/Windows \/ Chrome/);
  assert.doesNotMatch(first.official_text,/جهاز المشاهدة/);
  assert.ok(first.logs.some(event=>event.is_violation&&event.ip_address==='203.0.113.5'&&event.country==='SA'));
  assert.ok(first.logs.some(event=>event.source_ref.startsWith('audit_logs:')&&event.event_details_ar.includes('DEVICE_MISMATCH')));
  assert.equal((await pg.query("select count(*)::int as count from customer_evidence_logs where order_id=$1 and event_type='ORDER_STRIKE_RECONCILED'", [current])).rows[0].count,0);

  await pg.query("update orders set security_strikes=2 where id=$1",[current]);
  await pg.query("update orders set security_strikes=1 where id=$1",[direct]);
  const second=await get({orderId:current});
  assert.equal(second.violation_count,2);
  assert.equal(second.risk.level,'documented');
  assert.ok(second.logs.some(event=>event.is_violation&&event.event_type==='ORDER_STRIKE_RECONCILED'));
  const list=await get({filter:'violations'});
  assert.deepEqual(list.dossiers.map(({order_number,violation_count,risk})=>[order_number,violation_count,risk.level]).sort(),[['100',2,'documented'],['200',1,'watch'],['300',1,'watch']]);

  await pg.query('insert into order_verification_bursts(order_id) values ($1)',[current]);
  await pg.query("update order_verification_bursts set cooldown_until=now()+interval '30 minutes' where order_id=$1",[current]);
  const cooldown=await get({orderId:current});
  assert.equal(cooldown.violation_count,3);
  assert.ok(cooldown.logs.some(event=>event.is_violation&&event.event_details_ar.includes('RATE_BURST_COOLDOWN')));
});
