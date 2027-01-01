import test from 'node:test';
import { createCipheriv, randomBytes } from 'node:crypto';
import { checkImapEncryption } from '../lib/imap-envelope.js';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { ImapFlow } from 'imapflow';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import login from '../api/admin/login.js';
import session from '../api/admin/session.js';
import operations, { inventoryParentTerm } from '../api/admin/operations.js';
import { allowedAdmin, authenticatedAdmin, primaryAdminEmail, setSession } from '../lib/admin-auth.js';
import { decryptPassword } from '../lib/account-credentials.js';
import { trustedAdminBrowser } from './helpers/admin-browser.js';
import { generateTotp } from '../lib/totp.js';

const migration = filename => readFile(new URL('../supabase/migrations/' + filename, import.meta.url), 'utf8');

function responseStub() {
  const headers = new Map();
  return {
    statusCode: 0,
    headers,
    status(code) { this.statusCode = code; return this; },
    setHeader(key, value) { headers.set(key.toLowerCase(), value); return this; },
    getHeader(key) { return headers.get(key.toLowerCase()); },
    json(body) { this.body = body; return this; },
    send(body) { this.body = body; return this; },
  };
}

test('additional admins have the same trusted-device sessions and lose access when removed', context => {
  for (const [key,value] of Object.entries({
    ADMIN_EMAILS:'owner@example.com, staff@example.com', ADMIN_ADDITIONAL_EMAILS:' New@example.com ',
    ADMIN_SESSION_SECRET:'test-only-session',
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    context.after(() => previous === undefined ? delete process.env[key] : process.env[key] = previous);
  }
  assert.equal(primaryAdminEmail(),'owner@example.com');
  assert.equal(allowedAdmin('other@example.com'),false);
  const identity = {owner_state:'trusted',p_device_hash:'a'.repeat(64)};
  for (const email of ['owner@example.com','staff@example.com','new@example.com']) {
    assert.equal(allowedAdmin(email),true);
    const response = responseStub();
    setSession(response,{email,deviceHash:identity.p_device_hash});
    const request = {headers:{cookie:response.getHeader('set-cookie').split(';')[0]}};
    assert.equal(authenticatedAdmin(request,identity)?.email,email);
    assert.equal(authenticatedAdmin(request,{...identity,owner_state:'denied'}),null);
    if (email === 'new@example.com') {
      delete process.env.ADMIN_ADDITIONAL_EMAILS;
      assert.equal(authenticatedAdmin(request,identity),null);
    }
  }
});

test('only the primary admin can read scrubbed IMAP diagnostics in an order log',async t=>{
  for(const [key,value] of Object.entries({SUPABASE_URL:'https://database.example',SUPABASE_SERVICE_ROLE_KEY:'test',
    ADMIN_EMAILS:'owner@example.com,staff@example.com',ADMIN_SESSION_SECRET:'test-session',DEVICE_BINDING_SECRET:'test-device'})){
    const old=process.env[key];process.env[key]=value;
    t.after(()=>old===undefined?delete process.env[key]:process.env[key]=old);
  }
  const orderId='11111111-1111-4111-8111-111111111111';
  let reads=0,corrections=0;
  t.mock.method(globalThis,'fetch',async(input,options)=>{
    const table=new URL(input).pathname.split('/').pop();
    if(table==='check_admin_owner_device')return Response.json('trusted');
    if(table==='check_admin_login_block')return Response.json(false);
    if(table==='orders')return Response.json([{order_number:'22'}]);
    if(table==='correct_android_viewing_platform'){
      corrections++;
      assert.deepEqual(JSON.parse(options.body),{oid:orderId,actor:'owner@example.com',reason:'Confirmed app on same device'});
      return Response.json({status:'ok'});
    }
    if(table==='otp_imap_diagnostic'){
      reads++;
      assert.deepEqual(JSON.parse(options.body),{p_order:orderId});
      return Response.json({sync_status:'auth_failed',rejection_reason:'auth_failed',
        parsed_received_at:'2026-12-29T12:00:00Z',health_error:'private-error 775031',sealed:'private',otp_code:'775031'});
    }
    return Response.json([]);
  });
  const trusted=trustedAdminBrowser();
  for(const [email,owner] of [['staff@example.com',false],['owner@example.com',true]]){
    const signed=responseStub(),res=responseStub();
    setSession(signed,{email,deviceHash:trusted.deviceHash});
    const headers={host:'waleed.advpro.app','x-vercel-forwarded-for':'203.0.113.9',
      cookie:trusted.cookie+'; '+signed.getHeader('set-cookie').split(';')[0]};
    await operations({method:'GET',headers,query:{_route:'otp-admin',orderId}},res);
    assert.equal(res.statusCode,200);
    assert.equal(res.getHeader('Cache-Control'),'private, no-store');
    assert.equal(Object.hasOwn(res.body,'imap'),owner);
    assert.equal(reads,Number(owner));
    const saved=responseStub();
    await operations({method:'POST',headers:{...headers,origin:'https://waleed.advpro.app'},
      query:{_route:'otp-admin',orderId},body:{action:'correct_android_platform',reason:'Confirmed app on same device'}},saved);
    assert.equal(saved.statusCode,owner?200:403);
    assert.equal(corrections,Number(owner));
    if(owner){
      assert.equal(res.body.imap.rejection_reason,'auth_failed');
      assert.equal(res.body.imap.parsed_received_at,'2026-12-29T12:00:00.000Z');
    }
    assert.doesNotMatch(JSON.stringify(res.body),/private|775031|sealed|otp_code/);
  }
});

test('verified Gmail reconnect clears only the original automatic IMAP hold', async t=>{
  for(const [key,value] of Object.entries({SUPABASE_URL:'https://database.example',SUPABASE_SERVICE_ROLE_KEY:'test',
    ADMIN_EMAILS:'owner@example.com',ADMIN_SESSION_SECRET:'test-session',DEVICE_BINDING_SECRET:'test-device',
    IMAP_ENCRYPTION_KEY:'c'.repeat(64)})){
    const old=process.env[key];process.env[key]=value;
    t.after(()=>old===undefined?delete process.env[key]:process.env[key]=old);
  }
  const trusted=trustedAdminBrowser(),signed=responseStub();
  setSession(signed,{email:'owner@example.com',deviceHash:trusted.deviceHash});
  const headers={host:'waleed.advpro.app',origin:'https://waleed.advpro.app','x-vercel-forwarded-for':'203.0.113.9',
    cookie:trusted.cookie+'; '+signed.getHeader('set-cookie').split(';')[0]};
  const row={id:'11111111-1111-4111-8111-111111111111',mailbox_alias:'fixture@gmail.com',service_type:'crunchyroll',
    is_active:true,operational_status:'quarantined',integrity_status:'healthy',
    health_failure_reason:'imap_circuit_open:auth_failed',imap_circuit_opened_at:'2026-12-30T01:00:00Z'};
  let valid=false,changed=false;
  const writes=[];
  t.mock.method(ImapFlow.prototype,'connect',async()=>{
    if(!valid)throw Object.assign(Error('test'),{authenticationFailed:true});
  });
  for(const method of ['logout','close'])t.mock.method(ImapFlow.prototype,method,async()=>{});
  t.mock.method(globalThis,'fetch',async(input,options)=>{
    const url=new URL(input),table=url.pathname.split('/').pop();
    if(table==='check_admin_owner_device')return Response.json('trusted');
    if(table==='check_admin_login_block')return Response.json(false);
    if(table==='take_public_rate_limit')return Response.json(true);
    if(table==='email_accounts' && options.method==='PATCH'){
      writes.push([url.searchParams,JSON.parse(options.body)]);
      return Response.json(changed?[]:[{id:row.id}]);
    }
    return Response.json([row]);
  });
  const connect=async()=>{
    const res=responseStub();
    await operations({method:'POST',headers,body:{action:'connect_imap',accountId:row.id,appPassword:'abcdefghijklmnop'}},res);
    assert.doesNotMatch(JSON.stringify(res.body),/abcdefghijklmnop|imap:v1:|fixture@/);
    return res;
  };
  assert.equal((await connect()).body.code,'IMAP_AUTH_FAILED');
  assert.equal(writes.length,0);
  valid=true;
  assert.equal((await connect()).statusCode,200);
  const [filter,patch]=writes[0];
  assert.equal(filter.get('health_failure_reason'),'eq.'+row.health_failure_reason);
  assert.equal(filter.get('imap_circuit_opened_at'),'eq.'+row.imap_circuit_opened_at);
  assert.equal(patch.operational_status,'available');
  assert.equal(patch.health_failure_reason,null);
  assert.equal(patch.imap_last_success_at,undefined);
  changed=true;
  assert.equal((await connect()).statusCode,409);
  changed=false;
  row.health_failure_reason='manual_review';
  assert.equal((await connect()).statusCode,200);
  assert.equal(writes.at(-1)[1].operational_status,undefined);
  assert.equal(writes.at(-1)[1].health_failure_reason,undefined);
});

test('manual Crunchyroll orders encrypt legacy inventory and retry the rolled-back assignment', async context => {
  const settings = {
    SUPABASE_URL: 'https://database.example', SUPABASE_SERVICE_ROLE_KEY: 'test-service',
    ADMIN_EMAILS: 'owner@example.com', ADMIN_SESSION_SECRET: 'isolated-session-key',
    DEVICE_BINDING_SECRET: 'isolated-device-key', CREDENTIALS_ENCRYPTION_KEY: 'isolated-credential-key',
    VERCEL_ENV: 'production',
  };
  for (const [key, value] of Object.entries(settings)) {
    const previous = process.env[key];
    process.env[key] = value;
    context.after(() => previous === undefined ? delete process.env[key] : process.env[key] = previous);
  }
  const trusted = trustedAdminBrowser();
  const signed = responseStub();
  setSession(signed, { email: 'owner@example.com', deviceHash: trusted.deviceHash });
  const headers = {
    host: 'waleed.advpro.app', origin:'https://waleed.advpro.app', 'x-vercel-forwarded-for': '203.0.113.9',
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0',
    cookie: trusted.cookie + '; ' + signed.headers.get('set-cookie').split(';')[0],
  };
  const legacy = [1,2,3,4].map(n => ({ name: String(n), pin: String(n).repeat(4) }));
  let stored = legacy;
  const transactions = [];
  context.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    const path = url.pathname.replace('/rest/v1/', '');
    if (path === 'rpc/check_admin_owner_device') return Response.json('trusted');
    if (path === 'rpc/check_admin_login_block') return Response.json(false);
    if (path === 'stores') return Response.json([{ id: 'fixture-store' }]);
    if (path === 'orders') return Response.json([]);
    if (path === 'customers') return Response.json([{ id: 'fixture-customer' }]);
    if (path === 'rpc/loyalty_create_manual_order') {
      transactions.push(options.body);
      if (stored === legacy) return Response.json({
        code: '23514', message: 'violates check constraint "email_accounts_crunchyroll_pins_encrypted"',
      }, { status: 400 });
      return Response.json({ code: 'OK', id: 'fixture-order', assigned: true });
    }
    assert.equal(path, 'email_accounts');
    assert.equal(url.searchParams.get('store_id'), 'eq.fixture-store');
    assert.equal(url.searchParams.get('account_mode'), 'eq.shared');
    assert.match(url.searchParams.get('or'), /pin\.match\./);
    if (options.method === 'PATCH') {
      assert.equal(url.searchParams.get('id'), 'eq.fixture-account');
      stored = JSON.parse(options.body).crunchyroll_profiles;
      return new Response(null, { status: 204 });
    }
    return Response.json([{ id: 'fixture-account', crunchyroll_profiles: stored }]);
  });
  const reply = responseStub();
  await operations({
    method: 'POST', headers, body: {
      action: 'create_manual_order',
      manualOrder: { order_number: '12345', product_name: 'Fixture', service_type: 'crunchyroll' },
    },
  }, reply);
  assert.equal(reply.statusCode, 201);
  assert.equal(reply.body.assigned, true);
  assert.equal(transactions.length, 2);
  assert.equal(transactions[0], transactions[1]);
  assert.deepEqual(stored.map(({ name, pin }) => ({ name, pin: decryptPassword(pin) })), legacy);
});

test('three orders from the admin form respect service, capacity and duplicate numbers', async context => {
  const pg = new PGlite({ extensions:{pgcrypto} });
  context.after(() => pg.close());
  await pg.exec('create role anon; create role authenticated; create role service_role; create schema auth; create table auth.users(id uuid primary key);');
  for (const filename of (await readdir(new URL('../supabase/migrations/', import.meta.url))).filter(name=>name.endsWith('.sql')).sort()) {
    await pg.exec(await migration(filename));
  }
  const {rows:[store]} = await pg.query("insert into stores(salla_merchant_id,name) values('admin-test','Test') returning id");
  await pg.query(`insert into email_accounts(store_id,mailbox_alias,service_type,account_mode,max_slots,encrypted_connection)
    values ($1,'chat@example.test','chatgpt','private',1,'{}'),
           ($1,'general@example.test','general_subscription','shared',1,'{}')`,[store.id]);
  const env={SUPABASE_URL:'https://database.example',SUPABASE_SERVICE_ROLE_KEY:'test-service',
    ADMIN_EMAILS:'owner@example.com',ADMIN_SESSION_SECRET:'isolated-session-key',
    DEVICE_BINDING_SECRET:'isolated-device-key',VERCEL_ENV:'production'};
  for (const [key,value] of Object.entries(env)) {
    const previous=process.env[key];process.env[key]=value;
    context.after(()=>previous===undefined?delete process.env[key]:process.env[key]=previous);
  }
  const trusted=trustedAdminBrowser(), signed=responseStub();
  setSession(signed,{email:'owner@example.com',deviceHash:trusted.deviceHash});
  const headers={host:'waleed.advpro.app',origin:'https://waleed.advpro.app','x-vercel-forwarded-for':'203.0.113.9',
    'user-agent':'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0',
    cookie:trusted.cookie+'; '+signed.headers.get('set-cookie').split(';')[0]};
  context.mock.method(globalThis,'fetch',async (input,options)=>{
    const url=new URL(input),path=url.pathname.replace('/rest/v1/','');
    if(path==='rpc/check_admin_owner_device')return Response.json('trusted');
    if(path==='rpc/check_admin_login_block')return Response.json(false);
    if(path==='stores')return Response.json([store]);
    if(path==='orders'){
      const {rows}=await pg.query('select id from orders where store_id=$1 and order_number=$2',
        [store.id,url.searchParams.get('order_number').slice(3)]);
      return Response.json(rows);
    }
    const payload=JSON.parse(options.body);
    if(path==='customers'){
      const {rows}=await pg.query(`insert into customers(store_id,salla_customer_id,name,email) values($1,$2,$3,$4)
        on conflict(store_id,salla_customer_id) do update set name=excluded.name returning id`,
        [payload.store_id,payload.salla_customer_id,payload.name,payload.email]);
      return Response.json(rows);
    }
    assert.equal(path,'rpc/loyalty_create_manual_order');
    const {rows:[row]}=await pg.query('select loyalty_create_manual_order($1,$2,$3,$4) as result',
      [payload.p_fields,payload.p_assign,payload.p_note,payload.p_product_id]);
    return Response.json(row.result);
  });
  const create=async (order_number,service_type,product_name)=>{
    const reply=responseStub();
    await operations({method:'POST',headers,body:{action:'create_manual_order',
      manualOrder:{order_number,service_type,product_name,customer_name:'عميل تجريبي',
        account_mode:service_type==='chatgpt'?'private':'shared'}}},reply);
    return reply;
  };
  for (const [number,service,product,assigned] of [
    ['880001','chatgpt','ChatGPT Plus',true],
    ['880002','general_subscription','اشتراك رقمي',true],
    ['880003','chatgpt','ChatGPT Plus',false],
  ]) {
    const result=await create(number,service,product);
    assert.equal(result.statusCode,201,JSON.stringify(result.body));
    assert.equal(result.body.assigned,assigned);
  }
  assert.equal((await create('880001','chatgpt','ChatGPT Plus')).statusCode,409);
  const {rows}=await pg.query(`select o.order_number, e.mailbox_alias
    from orders o left join account_assignments a on a.order_id=o.id and a.released_at is null
    left join email_accounts e on e.id=a.email_account_id order by o.order_number`);
  assert.deepEqual(rows,[
    {order_number:'880001',mailbox_alias:'chat@example.test'},
    {order_number:'880002',mailbox_alias:'general@example.test'},
    {order_number:'880003',mailbox_alias:null},
  ]);
  const original=await pg.query("select id,expires_at,status from orders where order_number='880001'");
  const order=original.rows[0];
  const transition=async action=>(await pg.query('select admin_order_archive($1,$2) as result',[order.id,action])).rows[0].result;
  assert.equal(await transition('archive'),'archived');
  assert.equal(await transition('restore'),'restored');
  assert.deepEqual((await pg.query('select id,expires_at,status from orders where id=$1',[order.id])).rows[0],order);
  assert.equal(await transition('archive'),'archived');
  await pg.query("update orders set archived_at=now()-interval '11 days',purge_at=now()-interval '1 day' where id=$1",[order.id]);
  await pg.exec('select run_order_retention()');
  assert.equal((await pg.query('select count(*) from orders where id=$1',[order.id])).rows[0].count,0);
});

test('three failed admin logins persist one permanent ban, alert and audit event', async context => {
  const db = new PGlite();
  context.after(() => db.close());
  await db.exec('create role anon; create role authenticated; create role service_role bypassrls;');
  await db.exec([
    'create table public.audit_logs (id bigint generated always as identity primary key,',
    'actor_type text not null, actor_id text, action text not null, entity_type text not null,',
    "entity_id uuid, metadata jsonb not null default '{}', created_at timestamptz not null default now());",
  ].join(' '));
  await db.exec(await migration('031_admin_notification_bell.sql'));
  await db.exec(await migration('033_admin_permanent_ban.sql'));
  const acl = await db.query([
    "select has_function_privilege('anon', 'public.record_admin_login(inet,text,boolean,text,text,text,text)', 'execute') as anonymous_exec,",
    "has_table_privilege('authenticated', 'public.admin_security_alerts', 'select') as authenticated_read",
  ].join(' '));
  assert.deepEqual(acl.rows[0], { anonymous_exec: false, authenticated_read: false });

  for (const [key, value] of Object.entries({
    SUPABASE_URL: 'https://database.example',
    SUPABASE_ANON_KEY: 'test-anon',
    SUPABASE_SERVICE_ROLE_KEY: 'test-service',
    ADMIN_EMAILS: 'owner@example.com',
    ADMIN_SESSION_SECRET: 'test-session-secret-that-is-long-enough',
    DEVICE_BINDING_SECRET: 'test-device-binding-secret-that-is-long-enough',
    ADMIN_MFA_TOTP_SECRET: 'JBSWY3DPEHPK3PXP',
    VERCEL_ENV: 'production',
  })) {
    const previous = process.env[key];
    context.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }

  const trusted = trustedAdminBrowser();
  let authCalls = 0;
  context.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    const body = options?.body ? JSON.parse(options.body) : {};
    assert.equal(url.origin, 'https://database.example');
    if (url.pathname === '/auth/v1/token') {
      authCalls++;
      return Response.json({ error_code: 'invalid_credentials' }, { status: 400 });
    }
    if (url.pathname.endsWith('/check_admin_owner_device')) return Response.json(body.p_device_hash === trusted.deviceHash ? 'trusted' : 'unclaimed');
    if (url.pathname.endsWith('/check_admin_login_block')) {
      const { rows } = await db.query('select public.check_admin_login_block($1, $2) as banned', [body.p_ip, body.p_device_hash]);
      return Response.json(rows[0].banned);
    }
    if (url.pathname.endsWith('/record_admin_login')) {
      const { rows } = await db.query('select * from public.record_admin_login($1,$2,$3,$4,$5,$6,$7)', [
        body.p_ip, body.p_device_hash, body.p_failed, body.p_user_agent, body.p_country, body.p_device, body.p_browser,
      ]);
      return Response.json(rows);
    }
    if (url.pathname.endsWith('/unban_admin_login')) {
      const { rows } = await db.query('select public.unban_admin_login($1,$2) as lifted', [body.p_ban_id, body.p_actor]);
      return Response.json(rows[0].lifted);
    }
    if (url.pathname.endsWith('/admin_security_alerts')) {
      const { rows } = await db.query('select id from public.admin_security_alerts where not is_read');
      return Response.json(rows.slice(0, 1), { headers: { 'content-range': rows.length ? '0-0/' + rows.length : '*/0' } });
    }
    if (url.pathname.endsWith('/admin_notifications')) {
      const { rows } = await db.query("select * from public.admin_notifications where source = 'admin_security'");
      return Response.json(rows);
    }
    if (url.pathname.endsWith('/read_admin_security_alerts')) {
      await db.query('select public.read_admin_security_alerts()');
      return new Response(null, { status: 204 });
    }
    assert.fail('Unexpected upstream request');
  });

  const headers = {
    host: 'waleed.advpro.app',
    origin: 'https://waleed.advpro.app',
    'x-vercel-forwarded-for': '203.0.113.9',
    'x-vercel-ip-country': 'SA',
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0',
  };
  const credentials = { email: 'owner@example.com', password: 'incorrect', mfaCode: generateTotp('JBSWY3DPEHPK3PXP').code };
  async function submit(overrides = {}) {
    const response = responseStub();
    await login({ method: 'POST', headers, body: credentials, ...overrides }, response);
    return response;
  }

  const first = await submit();
  assert.equal(first.statusCode, 401);
  assert.equal(first.body.attemptsRemaining, 2);
  const browserCookie = first.headers.get('set-cookie').split(';')[0];
  headers.cookie = browserCookie;
  const second = await submit({ body:{ ...credentials, mfaCode:'invalid' } });
  assert.equal(second.statusCode, 401);
  assert.equal(second.body.code, 'ADMIN_MFA_INVALID');
  assert.equal(second.body.attemptsRemaining, 1);
  const third = await submit();
  assert.equal(third.statusCode, 403);
  assert.equal(third.body.code, 'ADMIN_DEVICE_BANNED');

  const fourth = await submit();
  assert.equal(fourth.statusCode, 403);
  assert.equal(fourth.body.code, 'ADMIN_DEVICE_BANNED');
  assert.equal(authCalls, 2);
  const changedAddress = await submit({ headers: { ...headers, 'x-vercel-forwarded-for': '203.0.113.10' } });
  const changedBrowser = await submit({ headers: { ...headers, cookie: '' } });
  assert.equal(changedAddress.statusCode, 403);
  assert.equal(changedBrowser.statusCode, 403);
  assert.equal(authCalls, 2);

  const blocks = await db.query('select * from public.admin_security_blocks');
  assert.equal(blocks.rows.length, 2);
  assert.ok(blocks.rows.every(row => row.is_permanently_banned && row.failed_attempts === 3));
  const alerts = await db.query('select * from public.admin_security_alerts');
  assert.equal(alerts.rows.length, 1);
  assert.equal(alerts.rows[0].details.country, 'SA');
  assert.equal(alerts.rows[0].details.browser, 'Chrome');
  assert.equal((await db.query('select * from public.audit_logs')).rows[0].action, 'admin_login_permanent_ban');

  const page = responseStub();
  await session({ method: 'GET', headers, query: { _route: 'admin-page' } }, page);
  assert.equal(page.statusCode, 403);
  assert.match(page.body, /قفل أمني/);
  const adminApi = responseStub();
  await operations({ method: 'GET', headers }, adminApi);
  assert.equal(adminApi.statusCode, 403);

  const cleanHeaders = { ...headers, cookie: '', 'x-vercel-forwarded-for': '203.0.113.99' };
  const signedSession = responseStub();
  setSession(signedSession, { email:'owner@example.com', deviceHash:trusted.deviceHash });
  const adminHeaders = { ...cleanHeaders, cookie: trusted.cookie + '; ' + signedSession.headers.get('set-cookie').split(';')[0] };
  const bell = responseStub();
  await operations({ method: 'GET', headers: adminHeaders, query: { _route: 'security-alerts' } }, bell);
  assert.equal(bell.statusCode, 200);
  assert.equal(bell.body.unread, 1);
  assert.equal(bell.body.notifications.length, 1);
  assert.equal(bell.body.notifications[0].severity, 'critical');
  assert.match(bell.body.notifications[0].message, /Windows.*Chrome.*SA.*203\.0\.113\.9.*UTC/);
  const read = responseStub();
  await operations({ method: 'POST', headers: adminHeaders, body: { action: 'mark_admin_security_alerts_read' } }, read);
  assert.equal(read.statusCode, 200);
  assert.equal((await db.query('select is_read from public.admin_security_alerts')).rows[0].is_read, true);
  assert.ok((await db.query('select read_at from public.admin_notifications')).rows[0].read_at);

  const unban = { method: 'POST', headers: cleanHeaders, body: { action: 'unban_admin_login', banId: alerts.rows[0].id } };
  const anonymous = responseStub();
  await operations(unban, anonymous);
  assert.equal(anonymous.statusCode, 401);
  const authenticated = responseStub();
  await operations({ ...unban, headers: adminHeaders }, authenticated);
  assert.equal(authenticated.statusCode, 200);
  assert.equal((await submit()).body.attemptsRemaining, 2);
});

function diagnosticFixture() {
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from('imap:v1:'));
  const data = Buffer.concat([cipher.update('private-marker'), cipher.final()]);
  const payload = 'imap:v1:' + Buffer.concat([iv,cipher.getAuthTag(),data]).toString('base64url');
  return {key,payload};
}

test('IMAP diagnostic authenticates the envelope and rejects corruption without exposing text',()=>{
  const {key,payload}=diagnosticFixture();
  assert.equal(checkImapEncryption(payload,key),'valid');
  assert.equal(checkImapEncryption(payload,key.toString('hex')),'valid');
  assert.equal(checkImapEncryption(payload,randomBytes(32)),'needs_update');
  assert.equal(checkImapEncryption(payload,''),'unavailable');
  assert.equal(checkImapEncryption(null,key),'disabled');
  for(const malformed of ['',payload+'=',payload.slice(0,20),payload.replace('v1','v2')]){
    assert.equal(checkImapEncryption(malformed,key),'needs_update');
  }
  for(const offset of [0,12,28]){
    const bytes=Buffer.from(payload.slice(8),'base64url');
    bytes[offset]^=1;
    assert.equal(checkImapEncryption('imap:v1:'+bytes.toString('base64url'),key),'needs_update');
  }
});

test('IMAP diagnostic and disconnect require admin access and redact failures', async context => {
  const {key,payload}=diagnosticFixture();
  const reads=[];
  let stored=payload;
  const serverKey=key.toString('base64');
  for (const [key,value] of Object.entries({
    IMAP_ENCRYPTION_KEY:serverKey, CREDENTIALS_ENCRYPTION_KEY:'isolated-credential-key',
    SUPABASE_URL:'https://database.example', SUPABASE_SERVICE_ROLE_KEY:'test-service',
    ADMIN_EMAILS:'owner@example.com', ADMIN_SESSION_SECRET:'isolated-session-key',
    DEVICE_BINDING_SECRET:'isolated-device-key', VERCEL_ENV:'production',
  })) {
    const previous=process.env[key];
    process.env[key]=value;
    context.after(()=>previous===undefined?delete process.env[key]:process.env[key]=previous);
  }
  const trusted=trustedAdminBrowser(), signed=responseStub();
  setSession(signed,{email:'owner@example.com',deviceHash:trusted.deviceHash});
  const headers={host:'waleed.advpro.app',origin:'https://waleed.advpro.app','x-vercel-forwarded-for':'203.0.113.9',
    'user-agent':'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0',
    cookie:trusted.cookie+'; '+signed.headers.get('set-cookie').split(';')[0]};
  const id='11111111-1111-4111-8111-111111111111', writes=[];
  let mode='success',rateAllowed=true;
  const buckets=[],imports=[];
  context.mock.method(globalThis,'fetch',async(input,options)=>{
    const url=new URL(input);
    if(url.pathname.endsWith('/check_admin_owner_device'))return Response.json('trusted');
    if(url.pathname.endsWith('/check_admin_login_block'))return Response.json(false);
    if(url.pathname.endsWith('/take_public_rate_limit')){
      buckets.push(JSON.parse(options.body));
      return Response.json(rateAllowed);
    }
    if(url.pathname.endsWith('/email_accounts')&&options.method==='POST'){
      imports.push(JSON.parse(options.body));
      return mode==='error'?Response.json({message:'private-marker'},{status:500}):Response.json(mode==='duplicate'?[]:[{id}]);
    }
    if(url.pathname.endsWith('/email_accounts')&&options.method==='GET'){
      reads.push(url.search);
      if(mode==='error')return Response.json({message:'private-marker'},{status:500});
      return Response.json(mode==='missing'?[]:[{imap_app_password_enc:stored}]);
    }
    if(url.pathname.endsWith('/email_accounts')&&options.method==='PATCH'){
      writes.push([url.search,JSON.parse(options.body)]);
      if(mode==='error')return Response.json({message:'private-marker'},{status:500});
      return Response.json(mode==='missing'?[]:[{id,imap_app_password_enc:'private-marker'}]);
    }
    return Response.json([]);
  });
  async function send(body,requestHeaders=headers){
    const res=responseStub();
    await operations({method:'POST',headers:requestHeaders,body:{action:'disconnect_imap',accountId:id,...body}},res);
    assert.equal(res.getHeader('Cache-Control'),'private, no-store');
    const serialized=JSON.stringify(res.body);
    assert.doesNotMatch(serialized,/private-marker|imap_app_password_enc|imap:v1:|IMAP_ENCRYPTION_KEY|appPassword/);
    assert.ok(!serialized.includes(serverKey) && !serialized.includes(payload));
    return res;
  }
  rateAllowed=false;
  for(const action of ['check_imap_encryption','connect_imap']){
    const limited=await send({action});
    assert.equal(limited.statusCode,429);
    assert.equal(limited.getHeader('Retry-After'),'60');
  }
  assert.deepEqual(buckets.map(b=>[b.p_scope,b.p_limit,b.p_window_seconds]),[['admin_imap_check',20,60],['admin_imap_connect',5,60]]);
  assert.ok(buckets.every(bucket=>/^[a-f0-9]{64}$/.test(bucket.p_key_hash)));
  rateAllowed=null;
  assert.equal((await send({action:'check_imap_encryption'})).statusCode,503);
  rateAllowed=true;
  const connect={action:'connect_imap'};
  assert.equal((await send(connect)).statusCode,400);
  for (const value of [null,1234567890123456,false,{},['a'.repeat(16)],'a'.repeat(15),'a'.repeat(17),'a'.repeat(15)+'!', 'a'.repeat(15)+'é','a'.repeat(15)+'١']){
    const denied=await send({...connect,appPassword:value});
    assert.equal(denied.statusCode,400);
    assert.equal(denied.body.code,'INVALID_IMAP_INPUT');
    if(typeof value==='string')assert.ok(!JSON.stringify(denied.body).includes(value));
  }
  assert.equal((await send({...connect,accountId:'invalid'})).statusCode,400);
  assert.equal((await send({...connect,'private-marker':'private-marker'})).statusCode,400);
  assert.equal((await send(connect,{...headers,origin:'https://untrusted.example'})).statusCode,403);
  assert.ok((await send(connect,{...headers,cookie:''})).statusCode>=400);
  assert.deepEqual(writes,[]);
  const check={action:'check_imap_encryption'};
  assert.equal((await send({...check,'private-marker':'private-marker'})).statusCode,400);
  assert.equal((await send(check,{...headers,origin:'https://untrusted.example'})).statusCode,403);
  assert.ok((await send(check,{...headers,cookie:''})).statusCode>=400);
  assert.equal((await send({...check,accountId:'invalid'})).statusCode,400);
  assert.equal((await send({...check,settings:{}})).statusCode,400);
  assert.deepEqual(reads,[]);
  for(const [value,status] of [[payload,'valid'],[null,'disabled'],['broken','needs_update']]){
    stored=value;
    const response=await send(check);
    assert.equal(response.statusCode,200);
    assert.equal(response.getHeader('Cache-Control'),'private, no-store');
    assert.deepEqual(Object.keys(response.body).sort(),['checked_at','status']);
    assert.equal(response.body.status,status);
    assert.ok(Number.isFinite(Date.parse(response.body.checked_at)));
  }
  stored=payload;
  delete process.env.IMAP_ENCRYPTION_KEY;
  assert.equal((await send(check)).statusCode,503);
  process.env.IMAP_ENCRYPTION_KEY=serverKey;
  mode='missing';
  assert.equal((await send(check)).statusCode,404);
  mode='error';
  assert.equal((await send(check)).statusCode,502);
  mode='success';
  assert.equal(reads.length,6);
  assert.ok(reads.every(query=>query==='?select=imap_app_password_enc&id=eq.'+id+'&limit=1'));
  assert.equal(writes.length,0);
  assert.equal((await send({}, {...headers,origin:'https://untrusted.example'})).statusCode,403);
  assert.ok((await send({}, {...headers,cookie:''})).statusCode>=400);
  assert.equal((await send({accountId:'invalid'})).statusCode,400);
  assert.equal((await send({settings:{}})).statusCode,400);
  assert.equal(writes.length,0);
  const result=await send({});
  assert.equal(result.statusCode,200);
  assert.deepEqual(result.body,{imap_configured:false,imap_last_checked_at:null,imap_status_read_failed:false});
  assert.deepEqual(writes,[['?select=id&id=eq.'+id,{imap_app_password_enc:null,imap_last_checked_at:null}]]);
  mode='missing';
  assert.equal((await send({})).statusCode,404);
  mode='error';
  assert.equal((await send({})).statusCode,502);

  const beforeImport=writes.length;
  const bulk={storeId:id,serviceType:'crunchyroll',entries:'fixture@gmail.com',accountMode:'shared'};
  const stock=async data=>{
    const response=responseStub();
    await operations({method:'POST',headers,body:{action:'bulk_import',bulk:data}},response);
    assert.equal(response.getHeader('Cache-Control'),'private, no-store');
    assert.doesNotMatch(JSON.stringify(response.body),/private-marker|imap_app_password_enc|imap:v1:|imapAppPassword/);
    return response;
  };
  for(const value of ['short','a'.repeat(17),'a'.repeat(15)+'!']){
    assert.equal((await stock({...bulk,imapAppPassword:value})).statusCode,400);
  }
  assert.equal(imports.length,0);
  assert.equal((await stock(bulk)).statusCode,502);
  mode='success';
  const saved=await stock(bulk);
  assert.equal(saved.statusCode,200);
  assert.equal(saved.body.report.inserted_count,1);
  assert.equal(imports.at(-1)[0].mailbox_alias,bulk.entries);
  mode='duplicate';
  const duplicate=await stock(bulk);
  assert.equal(duplicate.statusCode,200);
  assert.equal(duplicate.body.report.duplicate_count,1);
  assert.equal(writes.length,beforeImport,'import must not patch or re-enable an existing Gmail account');
  const expiry=Date.parse(imports.at(-1)[0].subscription_expires_at);
  assert.ok(expiry>Date.now()+364*86400000 && expiry<Date.now()+367*86400000);
  for(const row of [imports.at(-1)[0]]){
    assert.ok(!Object.hasOwn(row,'imap_app_password_enc')&&!Object.hasOwn(row,'imap_last_checked_at'));
  }
});

test('IMAP badge distinguishes missing, disconnected and configured states without a password form',async()=>{
  const source=await readFile(new URL('../ui/admin-dashboard.html',import.meta.url),'utf8');
  const {runInNewContext}=await import('node:vm');
  const [badge,category]=runInNewContext(source.slice(source.indexOf('function imapInventoryStatus('),source.indexOf('function renderAccounts()'))+';[imapStatusBadge,imapInventoryStatus]',{esc:String,fmt:String});
  const linked={imap_configured:true,imap_last_checked_at:'2026-12-21T12:00:00Z'};
  assert.equal(category(linked),'on');
  assert.equal(category({imap_configured:false}),'off');
  for(const reason of [{imap_status_read_failed:true},{imap_fail_count:1},{imapDiagnostic:'needs_update'}]){
    assert.equal(category({...linked,...reason}),'review');
  }
  assert.match(badge(linked),/is-configured.*2026-12-21.*بتوقيت الرياض/);
  assert.match(badge({...linked,imap_status_read_failed:true}),/is-warning/);
  assert.match(badge({imap_configured:false}),/is-off/);
  assert.doesNotMatch(source,/imap_app_password_enc|imap_password|save_imap_settings/);
});

test('the parent anniversary survives monthly seat changes and respects later renewals',()=>{
  const seat={customer_expires_at:'2027-01-28T18:00:00Z'};
  const old={service_type:'crunchyroll',created_at:'2026-12-29T18:00:00Z',subscription_expires_at:seat.customer_expires_at,account_assignments:[seat]};
  const effective=inventoryParentTerm(old,true);
  assert.equal(effective.subscription_expires_at,'2027-12-29T18:00:00.000Z');
  assert.equal(effective.account_assignments[0].customer_expires_at,'2027-01-28T18:00:00Z');
  assert.equal(inventoryParentTerm({...old,account_assignments:[]},true).subscription_expires_at,effective.subscription_expires_at);
  assert.equal(inventoryParentTerm({...old,account_assignments:[{customer_expires_at:'2027-02-27T18:00:00Z'}]},true).subscription_expires_at,effective.subscription_expires_at);
  const renewed={...old,subscription_expires_at:'2028-12-29T18:00:00Z'};
  assert.equal(inventoryParentTerm(renewed,true),renewed);
  assert.equal(inventoryParentTerm(old,false),old);
  assert.equal(inventoryParentTerm({...old,service_type:'chatgpt'},true).subscription_expires_at,seat.customer_expires_at);
  assert.equal(inventoryParentTerm({...old,created_at:'2024-02-29T18:00:00Z',subscription_expires_at:null},true).subscription_expires_at,'2025-02-28T18:00:00.000Z');
});
