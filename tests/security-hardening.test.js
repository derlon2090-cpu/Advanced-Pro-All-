import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import worker from '../worker/index.js';

test('legacy Worker cannot disclose order links or issue an MFA-free admin session', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Worker must not query upstream'); });
  for (const path of ['/api/public/lookup','/api/admin/login','/api/admin/session']) {
    const result = await worker.fetch(new Request('https://advpro.app' + path, { method: path.endsWith('login') || path.endsWith('lookup') ? 'POST' : 'GET' }), {});
    assert.equal(result.status,503,path);
  }
});

test('hardening migration restricts legacy tables and serializes first device claims', async t => {
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create table stores(id uuid primary key);
    create table customers(id uuid primary key);
    create table email_accounts(id uuid primary key, account_mode text);
    create table account_assignments(order_id uuid, email_account_id uuid, released_at timestamptz);
    create table incoming_messages(id uuid primary key);
    create table audit_logs(id uuid primary key);
    create table orders(
      id uuid primary key, tracking_token text, order_number text, customer_phone text,
      device_bind_token_hash text, locked_device_fingerprint_hash text,
      locked_browser_fingerprint_hash text, locked_device_name text,
      locked_browser_family text, locked_os_name text,
      device_physical_signals jsonb, trusted_browser_hashes jsonb,
      registered_city_hash text, registered_city_name text, registered_country_code text,
      device_last_seen_at timestamptz, updated_at timestamptz,
      acknowledged_at timestamptz, payment_status text, status text,
      expires_at timestamptz, cooldown_until timestamptz);
    create function verify_order_phone_last4(p_order_id uuid,p_last4 text)
      returns jsonb language sql as $$ select case when p_last4='1234'
      then '{"status":"verified"}'::jsonb else '{"status":"invalid","attempts_remaining":4}'::jsonb end $$;
  `);
  const sql = await readFile(new URL('../supabase/migrations/20261203040000_critical_high_security_hardening.sql', import.meta.url), 'utf8');
  await pg.exec(sql);
  const acl = await pg.query("select has_table_privilege('anon','public.customers','SELECT') as customers, has_table_privilege('authenticated','public.email_accounts','SELECT') as accounts, has_table_privilege('service_role','public.customers','SELECT') as service");
  assert.deepEqual(acl.rows[0], { customers:false, accounts:false, service:true });
  const id = '11111111-1111-4111-8111-111111111111';
  await pg.query("insert into orders(id,tracking_token,customer_phone,payment_status,status,expires_at) values ($1,'token-123','05000001234','paid','delivered',now()+interval '1 day')", [id]);
  const device = { token_hash:'a'.repeat(64), physical_hash:'b'.repeat(64), browser_hash:'c'.repeat(64), signals:{gpu:'d'.repeat(64)} };
  const first = await pg.query('select claim_order_first_device($1,$2,$3,$4::jsonb) as result', [id,'token-123','1234',JSON.stringify(device)]);
  assert.equal(first.rows[0].result.code,'OK');
  const second = await pg.query('select claim_order_first_device($1,$2,$3,$4::jsonb) as result', [id,'token-123','1234',JSON.stringify({...device,token_hash:'e'.repeat(64)})]);
  assert.equal(second.rows[0].result.code,'ALREADY_BOUND');
  const saved = await pg.query('select device_bind_token_hash from orders where id=$1',[id]);
  assert.equal(saved.rows[0].device_bind_token_hash,device.token_hash);
  const secondOrder = '22222222-2222-4222-8222-222222222222';
  const accountId = '33333333-3333-4333-8333-333333333333';
  await pg.query("insert into email_accounts(id,account_mode) values ($1,'shared')",[accountId]);
  await pg.query('update orders set acknowledged_at=now() where id=$1',[id]);
  await pg.query("insert into orders(id,tracking_token,device_bind_token_hash,acknowledged_at,payment_status,status,expires_at) values ($1,'token-456',$2,now(),'paid','delivered',now()+interval '1 day')",[secondOrder,'e'.repeat(64)]);
  await pg.query('insert into account_assignments(order_id,email_account_id) values ($1,$3),($2,$3)',[id,secondOrder,accountId]);
  const start = await pg.query('select chatgpt_verification_window($1,$2,$3,$4,true) as result',[id,accountId,'token-123',device.token_hash]);
  assert.equal(start.rows[0].result.code,'OK');
  const blocked = await pg.query('select chatgpt_verification_window($1,$2,$3,$4,true) as result',[secondOrder,accountId,'token-456','e'.repeat(64)]);
  assert.equal(blocked.rows[0].result.code,'BUSY');
  const resumed = await pg.query('select chatgpt_verification_window($1,$2,$3,$4,false) as result',[id,accountId,'token-123',device.token_hash]);
  assert.equal(resumed.rows[0].result.resumed,true);
});

test('selected streaming device survives a screen reset attempt', async t => {
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.exec(`create role anon; create role authenticated; create role service_role;
    create table orders(id uuid primary key, bound_stream_device_type text,
      bound_stream_device_name text, bound_stream_device_fingerprint text,
      bound_stream_at timestamptz);`);
  const sql = await readFile(new URL('../supabase/migrations/20261204000000_permanent_stream_device.sql', import.meta.url), 'utf8');
  await pg.exec(sql);
  const id = '11111111-1111-4111-8111-111111111111';
  await pg.query('insert into orders(id) values ($1)', [id]);
  await pg.query("update orders set bound_stream_device_type='tv', bound_stream_device_name='Living room', bound_stream_at=now() where id=$1", [id]);
  await assert.rejects(pg.query('update orders set bound_stream_device_type=null, bound_stream_device_name=null where id=$1', [id]), /STREAM_DEVICE_PERMANENTLY_LOCKED/);
  const { rows:[device] } = await pg.query('select bound_stream_device_type, bound_stream_device_name, device_permanently_locked from orders where id=$1', [id]);
  assert.deepEqual(device, { bound_stream_device_type:'tv', bound_stream_device_name:'Living room', device_permanently_locked:true });
  const direct = '22222222-2222-4222-8222-222222222222';
  await pg.query("insert into orders(id,bound_stream_device_type) values ($1,'apple')", [direct]);
  assert.equal((await pg.query('select device_permanently_locked from orders where id=$1', [direct])).rows[0].device_permanently_locked,true);
});
