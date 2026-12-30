import { sallaCustomerPhone } from '../lib/salla-order-phone.js';
import { createHmac } from 'node:crypto';
import { location as deviceLocation } from '../lib/verify-device-api.js';
import { observed } from '../lib/session-proof.js';
import { requestSessionDetails } from '../lib/session-log-api.js';
import { encryptPassword } from '../lib/account-credentials.js';
import { encryptTotpSecret } from '../lib/credential-secrets.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import chatgpt from '../api/public/chatgpt.js';
import crunchyroll from '../api/public/crunchyroll.js';
import lookup from '../api/public/lookup.js';
import track from '../api/public/track.js';
import compensate from '../api/public/compensate.js';
import { bindingCookieName, createBinding } from '../lib/device-binding.js';
import { destructiveMigrationLines } from '../scripts/migration-guard.mjs';
import { preauthCookie } from './helpers/preauth-cookie.js';

const migration = filename => readFile(new URL('../supabase/migrations/' + filename, import.meta.url), 'utf8');
const order = '11111111-1111-4111-8111-111111111111';
const expiredSeat = '22222222-2222-4222-8222-222222222222';
const sharedAccount = '33333333-3333-4333-8333-333333333333';
const token = 'tracking_token_test_123456789';

function responseStub() {
  return {
    headers: new Map(),
    status(code) { this.statusCode = code; return this; },
    setHeader(name, value) { this.headers.set(name, value); return this; },
    json(body) { this.body = body; return this; },
  };
}

function configure(context) {
  for (const [key, value] of Object.entries({ SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_ROLE_KEY: 'test-only', CREDENTIALS_ENCRYPTION_KEY: 'test-encryption', DEVICE_BINDING_SECRET: 'test-device-binding' })) {
    const previous = process.env[key];
    process.env[key] = value;
    context.after(() => previous === undefined ? delete process.env[key] : (process.env[key] = previous));
  }
}

async function database(context) {
  const pg = new PGlite();
  context.after(() => pg.close());
  await pg.exec(`
    create role anon; create role authenticated; create role service_role;
    create type public.order_status as enum ('delivered','expired','suspended_security');
    create table public.orders(id uuid primary key, order_number text not null, status public.order_status not null,
      expires_at timestamptz, updated_at timestamptz);
    create table public.email_accounts(id uuid primary key, mailbox_alias text, account_mode text);
    create table public.account_assignments(id uuid primary key default gen_random_uuid(), email_account_id uuid,
      order_id uuid, released_at timestamptz);
    create table public.compensation_requests(id uuid default gen_random_uuid(), order_id uuid,
      status text, device_mismatch_blocked boolean);
  `);
  await pg.exec(await migration('031_admin_notification_bell.sql'));
  await pg.exec(await migration('20261129000100_subscription_protection.sql'));
  await pg.query("insert into orders values ($1, '12345', 'delivered', now()+interval '30 days', now())", [order]);
  return pg;
}

test('shared ChatGPT verification blocks the third attempt and alerts once, private verification bypasses the burst window', async context => {
  configure(context);
  const pg = await database(context);
  const { rawToken, tokenHash } = createBinding();
  let accountMode = 'shared';
  let burstCalls = 0;
  context.mock.method(globalThis, 'fetch', async (input, options) => {
    const { pathname } = new URL(input);
    if (pathname.endsWith('/take_public_rate_limit')) return Response.json(true);
    if (pathname.endsWith('/check_lookup_failure_guard')) return Response.json({blocked:false});
    if (pathname.endsWith('/system_settings') || pathname.endsWith('/audit_logs')) return Response.json([]);
    if (pathname.endsWith('/orders')) return Response.json([{
      id: order, order_number: '12345', service_type: 'chatgpt', product_name: 'ChatGPT Plus',
      status: 'delivered', expires_at: '2099-01-01T00:00:00Z', acknowledged_at: new Date().toISOString(),
      device_bind_token_hash: tokenHash,
      account_assignments: [{ email_account_id: sharedAccount, email_accounts: { account_mode: accountMode, totp_secret: encryptTotpSecret('JBSWY3DPEHPK3PXP') } }],
    }]);
    if (pathname.endsWith('/chatgpt_verification_window')) {
      assert.equal(JSON.parse(options.body).p_start, true);
      return Response.json({ code:'OK', started_at:new Date().toISOString(), expires_at:new Date(Date.now()+600000).toISOString() });
    }
    if (pathname.endsWith('/check_order_verification_burst')) {
      burstCalls++;
      const body = JSON.parse(options.body);
      const { rows } = await pg.query('select public.check_order_verification_burst($1,$2,$3) as retry', [
        body.p_order_id, body.p_delivery_id, body.p_count_repeat,
      ]);
      return Response.json(rows[0].retry);
    }
    assert.fail('Unexpected database request ' + pathname);
  });
  async function issue() {
    const response = responseStub();
    await chatgpt({
      method: 'POST', query: { _route: 'code', token }, body: { officialAppConfirmed: true, startVerification:true },
      headers: { host: 'gpt.advpro.app', cookie: bindingCookieName(order) + '=' + rawToken, 'x-device-bind-anchor': rawToken },
    }, response);
    return response;
  }
  assert.equal((await issue()).statusCode, 200);
  assert.equal((await issue()).statusCode, 200);
  const denied = await issue();
  assert.equal(denied.statusCode, 429);
  assert.equal(denied.body.code, 'RATE_BURST_COOLDOWN');
  assert.equal(denied.headers.get('Retry-After'), '1800');
  assert.equal((await issue()).statusCode, 429);
  const alerts = await pg.query('select category, message from admin_notifications');
  assert.equal(alerts.rows.length, 1);
  assert.equal(alerts.rows[0].category, 'security');
  assert.match(alerts.rows[0].message, /#12345/);

  accountMode = 'private';
  for (let i = 0; i < 3; i++) assert.match((await issue()).body.code, /^\d{6}$/);
  assert.equal(burstCalls, 4);

  await pg.exec("update order_verification_bursts set cooldown_until=now()-interval '1 second', last_delivery_id=null");
  const checkDelivery = async id => (await pg.query('select check_order_verification_burst($1,$2,false) as retry', [order, id])).rows[0].retry;
  assert.equal(await checkDelivery('message-a'), 0);
  assert.equal(await checkDelivery('message-a'), 0);
  assert.equal(await checkDelivery('message-b'), 0);
  assert.equal(await checkDelivery('message-c'), 1800);
});

test('expired responses use an allowlist across order, service, verification and warranty endpoints', async context => {
  configure(context);
  const expired = {
    id: order, order_number: '12345', product_name: 'ChatGPT Plus', status: 'delivered',
    starts_at: '2020-01-01T00:00:00Z', expires_at: '2020-01-31T00:00:00Z',
    renewal_url: 'https://store.example/renew', tracking_token: token, referral_code: 'REF001',
    account_email: 'sensitive@example.com', account_password: 'secret-password',
    two_factor_code: '985432', approval_link: 'https://example.com/private',
  };
  context.mock.method(globalThis, 'fetch', async input => {
    const { pathname } = new URL(input);
    if (pathname.endsWith('/take_public_rate_limit')) return Response.json(true);
    if (pathname.endsWith('/check_lookup_failure_guard')) return Response.json({blocked:false});
    if (pathname.endsWith('/orders')) return Response.json([expired]);
    if (pathname.endsWith('/referral_rewards')) return Response.json([{ id: 1 }]);
    if (/\/(system_settings|public_lookup_limits|check_order_enumeration_limit)$/.test(pathname)) return Response.json([]);
    assert.fail('An expired order reached ' + pathname);
  });
  const cases = [
    [lookup, 'POST', {}], [chatgpt, 'POST', { _route: 'access' }],
    [crunchyroll, 'POST', { _route: 'access' }], [chatgpt, 'POST', { _route: 'code' }],
    [crunchyroll, 'POST', { _route: 'reset-screen' }], [track, 'GET', {}],
    [track, 'GET', { view: 'verification' }], [track, 'GET', { view: 'credentials' }], [compensate, 'GET', {}],
  ];
  for (const [handler, method, query] of cases) {
    const response = responseStub();
    await handler({ method, headers: { host: 'advpro.app', cookie: preauthCookie() }, query: { token, ...query }, body: { orderNumber: '12345' } }, response);
    assert.equal(response.statusCode, 410);
    assert.equal(response.body.code, 'SUBSCRIPTION_EXPIRED');
    assert.equal(response.body.order_number, '12345');
    assert.equal(response.body.renewal_url, expired.renewal_url);
    assert.ok(Object.keys(response.body).every(key => ['code','status','explanation','order_number','product_title','activated_at','expires_at','renewal_url','renewalUrl','referral_code'].includes(key)));
    assert.ok(!JSON.stringify(response.body).includes('secret-password'));
  }
  expired.status = 'expired';
  expired.expires_at = '2099-01-31T00:00:00Z';
  const response = responseStub();
  await track({ method: 'GET', headers: { host: 'advpro.app' }, query: { token } }, response);
  assert.equal(response.body.code, 'SUBSCRIPTION_EXPIRED');
});

test('reclaiming an expired shared seat alerts once and counts only valid subscribers', async context => {
  const pg = await database(context);
  await pg.query("insert into email_accounts values ($1, 'shared@example.com', 'shared')", [sharedAccount]);
  await pg.query("insert into orders values ($1, '12346', 'delivered', now()-interval '1 day', now())", [expiredSeat]);
  await pg.query('insert into account_assignments (email_account_id, order_id) values ($1,$2),($1,$3)', [sharedAccount, order, expiredSeat]);
  const { rows } = await pg.query('select * from reclaim_expired_account_slots()');
  assert.equal(rows[0].active_slots, 1);
  assert.equal(rows[0].released_slots, 1);
  assert.equal((await pg.query('select * from reclaim_expired_account_slots()')).rows.length, 0);
  const alerts = await pg.query('select category,severity,entity_id from admin_notifications');
  assert.deepEqual(alerts.rows, [{ category: 'inventory', severity: 'warning', entity_id: sharedAccount }]);
});

test('credential reveal requires phone last four digits and a verified device', async context => {
  configure(context);
  const { rawToken, tokenHash } = createBinding();
  const account = { mailbox_alias: 'shared@example.test', encrypted_connection: {} };
  context.mock.method(globalThis, 'fetch', async (input, options = {}) => {
    const { pathname } = new URL(input);
    if (pathname.endsWith('/system_settings')) return Response.json([]);
    if (pathname.endsWith('/take_public_rate_limit')) return Response.json(true);
    if (pathname.endsWith('/verify_order_phone_last4')) {
      const body = JSON.parse(options.body);
      return Response.json(body.p_last4 === '4567' ? { status:'verified' } : { status:'invalid', attempts_remaining:4 });
    }
    if (pathname.endsWith('/audit_logs')) {
      assert.equal(JSON.parse(options.body).action, 'customer_credential_reveal');
      return Response.json({});
    }
    if (pathname.endsWith('/orders')) return Response.json([{
      id: order, order_number: '12345', product_name: 'ChatGPT Plus', service_type: 'chatgpt',
      status: 'delivered', acknowledged_at: null, expires_at: '2099-01-01T00:00:00Z', customer_phone:'0501234567',
      device_bind_token_hash: tokenHash, account_assignments: [{ customer_expires_at:'2099-01-01T00:00:00Z', email_accounts: account }],
    }]);
    assert.fail('Unexpected request during credential refresh ' + pathname);
  });
  async function refresh(headers, phoneLast4) {
    const response = responseStub();
    await track({ method: phoneLast4 ? 'POST' : 'GET', headers: { host: 'gpt.advpro.app', origin:'https://gpt.advpro.app', ...headers }, query: phoneLast4 ? { token, _route:'vault-reveal' } : { token, view:'credentials' }, body: phoneLast4 ? { phoneLast4 } : {} }, response);
    return response;
  }
  const verified = { cookie: bindingCookieName(order) + '=' + rawToken, 'x-device-bind-anchor': rawToken };
  account.encrypted_connection.password = encryptPassword('first-password');
  assert.equal((await refresh(verified)).body.code, 'PHONE_LAST4_REQUIRED');
  assert.equal((await refresh(verified,'0000')).body.code, 'PHONE_LAST4_INVALID');
  assert.equal((await refresh(verified,'4567')).body.account_password, 'first-password');
  account.encrypted_connection.password = encryptPassword('rotated-password');
  assert.equal((await refresh(verified,'4567')).body.account_password, 'rotated-password');
  const denied = await refresh({},'4567');
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.body.code, 'DEVICE_MISMATCH');
  assert.equal(denied.body.can_reset_device, false);
});

test('migration guard catches destructive SQL across whitespace and comments', () => {
  assert.deepEqual(destructiveMigrationLines("-- drop table x\nselect 'drop table y';\nDROP /* comment */ TABLE IF EXISTS y;\nalter table x\n  drop\n  column secret;"), [3, 5]);
});

test('Crunchyroll banner verifies the network against the Salla phone country', async context => {
  configure(context);
  const { rawToken, tokenHash } = createBinding();
  const record = {
    id:order, order_number:'12345', product_name:'Crunchyroll', service_type:'crunchyroll',
    status:'delivered', expires_at:'2099-01-01T00:00:00Z', device_bind_token_hash:tokenHash,
    registered_country_code:'FR', salla_order_id:'123456', customer_phone:'+966553333333',
  };
  context.mock.method(globalThis,'fetch',async input => {
    const url = new URL(input);
    if (url.pathname.endsWith('/take_public_rate_limit')) return Response.json(true);
    if (url.pathname.endsWith('/orders')) return Response.json([record]);
    if (url.pathname.endsWith('/salla_oauth_credentials')) return Response.json([]);
    if (url.hostname === 'api.salla.dev' && url.pathname.endsWith('/orders/123457')) {
      return Response.json({ data:{ id:123457, customer:{ mobile:553333333, mobile_code:'+966' } } });
    }
    assert.fail('Unexpected banner location request: ' + url.pathname);
  });
  const priorToken = process.env.SALLA_ACCESS_TOKEN;
  process.env.SALLA_ACCESS_TOKEN = 'test-salla';
  context.after(()=>{if (priorToken === undefined) delete process.env.SALLA_ACCESS_TOKEN; else process.env.SALLA_ACCESS_TOKEN = priorToken;});
  const signedDevice = { cookie:bindingCookieName(order)+'='+rawToken, 'x-device-bind-anchor':rawToken };
  async function location(country, binding = signedDevice) {
    const response = responseStub();
    await track({method:'GET',headers:{host:'anime.advpro.app','x-vercel-ip-country':country,...binding},
      query:{token,view:'banner-location'}},response);
    return response;
  }
  assert.equal(sallaCustomerPhone({mobile:'٠٥٥٣٣٣٣٣٣٣',mobile_code:'+966'}),'+966553333333');
  assert.equal(sallaCustomerPhone({mobile:'00966553333333',mobile_code:'+966'}),'+966553333333');
  const sa = await location('SA');
  assert.deepEqual(sa.body,{country:'SA',registeredCountry:'FR',matches:false,networkRisk:false,sallaMatches:true});
  assert.equal((await location('FR')).body.sallaMatches,false);
  // A Saudi visitor can reach the function through a French proxy. Never show
  // Paris in the banner, session proof, device registration or session log.
  const oldGeo = process.env.CRUNCHYROLL_GEO_PROXY_SECRET;
  process.env.CRUNCHYROLL_GEO_PROXY_SECRET='synthetic-proxy-signature-key';
  context.after(()=>oldGeo===undefined?delete process.env.CRUNCHYROLL_GEO_PROXY_SECRET:process.env.CRUNCHYROLL_GEO_PROXY_SECRET=oldGeo);
  const proxyHeaders=(country,mode='verified')=>{
    const assertion='v2;'+Date.now()+';'+country+';'+mode+';192.0.2.112';
    return {host:'anime.advpro.app','x-vercel-ip-country':'FR','x-vercel-ip-city':'Paris',
      'x-advpro-geo-assertion':assertion,
      'x-advpro-geo-signature':createHmac('sha256',process.env.CRUNCHYROLL_GEO_PROXY_SECRET)
        .update('anime.advpro.app\nGET\n'+assertion).digest('hex')};
  };
  for (const [headers,expected,status=200] of [[proxyHeaders('SA'),'SA'],[proxyHeaders('FR'),'FR'],
    [proxyHeaders('XX','unknown'),null],[{...proxyHeaders('SA'),'x-advpro-geo-signature':'0'.repeat(64)},null,503]]){
    const req={method:'GET',headers};
    const banner=await location('FR',{...signedDevice,...headers});
    assert.equal(banner.statusCode,status);
    if(status===200){
      assert.equal(banner.body.country,expected);
      assert.equal(banner.body.networkRisk,!expected);
    }else assert.equal(banner.body.country,undefined);
    assert.equal(deviceLocation(req).country,expected);
    assert.equal(deviceLocation(req).cityName,null);
    assert.equal(observed(req).country,expected);
    assert.equal(observed(req).city,'');
    assert.equal(requestSessionDetails(req).location_label,expected);
    if(expected==='SA')assert.doesNotMatch(observed(req).location,/فرنسا|Paris/);
  }
  assert.equal((await location('XX')).body.sallaMatches,null);
  assert.equal((await location('SA',{})).statusCode,403);
  record.salla_order_id = '123457';
  record.customer_phone = '553333333';
  assert.equal((await location('SA')).body.sallaMatches,true);
  record.salla_order_id = 'manual:123';
  assert.equal((await location('SA')).body.sallaMatches,null);
});

test('Crunchyroll keeps a profile through grace, groups dates and rotates only after the last seat', async context => {
  const pg=new PGlite();
  context.after(()=>pg.close());
  await pg.exec(`
    create role anon; create role authenticated; create role service_role;
    create type order_status as enum ('active','expired','cancelled','received','suspended','suspended_security');
    create table orders(id uuid primary key, store_id uuid, service_type text, payment_status text, status order_status,
      expires_at timestamptz, updated_at timestamptz, duration_days integer, requested_account_mode text);
    create table email_accounts(id uuid primary key, store_id uuid, mailbox_alias text, service_type text,
      account_mode text, credential_scope text default 'managed_external',is_active boolean default true, archived_at timestamptz,
      integrity_status text default 'healthy',operational_status text default 'available',subscription_expires_at timestamptz,
      max_slots integer default 4,last_provisioned_at timestamptz,health_score integer,created_at timestamptz default now(),
      password_updated_at timestamptz,archive_reason text,encrypted_connection jsonb);
    create table account_assignments(id uuid primary key default gen_random_uuid(),order_id uuid unique,email_account_id uuid,
      assigned_at timestamptz default now(),released_at timestamptz,profile_number smallint);
    create table audit_logs(store_id uuid, actor_type text, actor_id text, action text, entity_type text, entity_id uuid);
  `);
  await pg.exec(await migration('031_admin_notification_bell.sql'));
  await pg.exec("alter table admin_notifications add column category text not null default 'system'");
  await pg.exec(await migration('20261205140000_crunchyroll_expiry_grace_and_cohorts.sql'));
  await pg.exec('create trigger assign_profile before insert or update of email_account_id,released_at on account_assignments for each row execute function assign_crunchyroll_profile()');
  const other='44444444-4444-4444-8444-444444444444', buyer='55555555-5555-4555-8555-555555555555';
  await pg.query(`insert into email_accounts(id,store_id,mailbox_alias,service_type,account_mode)
    values($1,$1,'near@example.test','crunchyroll','shared'),($2,$1,'empty@example.test','crunchyroll','shared')`,[sharedAccount,other]);
  await pg.query(`insert into orders values
    ($1,$3,'crunchyroll','paid','active',now()+interval '29 days',now(),30,'shared'),
    ($2,$3,'crunchyroll','paid','active',now()-interval '1 hour',now(),30,'shared'),
    ($4,$3,'crunchyroll','paid','received',null,now(),30,'shared')`,[order,expiredSeat,sharedAccount,buyer]);
  await pg.query('insert into account_assignments(order_id,email_account_id) values($1,$3),($2,$3)',[order,expiredSeat,sharedAccount]);
  await pg.exec('select reconcile_account_assignments()');
  assert.ok((await pg.query('select crunchyroll_reserved_seat($1) booking',[expiredSeat])).rows[0].booking.reserved_until);
  assert.equal((await pg.query('select status from orders where id=$1',[expiredSeat])).rows[0].status,'expired');
  const rotate = () => pg.query("select store_crunchyroll_cohort_rotation($1,'{\"alg\":\"aes-256-gcm\",\"ciphertext\":\"fixture\"}','admin') result",[sharedAccount]).then(x=>x.rows[0].result.code);
  assert.equal(await rotate(),'ROTATION_NOT_READY');
  assert.equal((await pg.query('select * from admin_password_rotation_queue')).rows.length,0);
  const assigned=await pg.query('select claim_order_inventory_seat(o) id from orders o where id=$1',[buyer]);
  assert.equal(assigned.rows[0].id,sharedAccount);
  assert.equal((await pg.query('select profile_number from account_assignments where order_id=$1',[buyer])).rows[0].profile_number,3);
  await pg.query("update orders set expires_at=now()-interval '12 hours' where id in ($1,$2,$3)",[order,expiredSeat,buyer]);
  const released=await pg.query('select * from reclaim_expired_account_slots()');
  assert.equal(released.rows[0].released_slots,3);
  const finalReservation=await pg.query('select crunchyroll_reserved_seat($1) booking',[expiredSeat]);
  assert.equal(finalReservation.rows[0].booking,null);
  assert.equal((await pg.query('select id from admin_password_rotation_queue')).rows[0]?.id,sharedAccount);
  assert.equal(await rotate(),'OK');
  assert.equal((await pg.query('select * from admin_password_rotation_queue')).rows.length,0);
  assert.equal(await rotate(),'ROTATION_NOT_READY');
});

test('expired Crunchyroll actions expose only server-confirmed reservation and renewal fields', async context => {
  configure(context);
  const expires=new Date(Date.now()-1000).toISOString(), until=new Date(Date.now()+43200000-1000).toISOString();
  context.mock.method(globalThis,'fetch',async input => {
    const {pathname}=new URL(input);
    if (pathname.endsWith('/take_public_rate_limit')) return Response.json(true);
    if (pathname.endsWith('/orders')) return Response.json([{
      id:order, service_type:'crunchyroll',status:'delivered',expires_at:expires,account_password:'private-secret',
    }]);
    if (pathname.endsWith('/system_settings')) return Response.json([]);
    if (pathname.endsWith('/crunchyroll_reserved_seat')) return Response.json({reserved_until:until});
    assert.fail('Expired order reached '+pathname);
  });
  for (const [route,method] of [['reset-screen','POST'],['troubleshoot','POST'],['swap-screen','POST']]) {
    const denied=responseStub();
    await crunchyroll({method,query:{_route:route,token},body:{token},headers:{host:'anime.advpro.app'}},denied);
    assert.equal(denied.statusCode,410);
    assert.equal(denied.body.seat_reserved_until,until);
    assert.equal(denied.body.expires_at,expires);
    assert.equal(denied.body.account_password,undefined);
  }
});
