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
  const db=async path=>path.startsWith('orders?')?result([order]):path.startsWith('customer_evidence_logs?')?result(logs):result(tickets);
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
  assert.match(imap,/imap_total_timeout/);
  assert.match(imap,/8000/);
  assert.match(chatgpt,/_route === 'totp'[\s\S]*allowed\(request, 1, 8000\)/);
  assert.match(crunchy,/allowed\(request, 1, 8000\)/);
  assert.match(chatgpt,/PORTAL_HOST_MISMATCH/);
  assert.match(crunchy,/PORTAL_HOST_MISMATCH/);
});
