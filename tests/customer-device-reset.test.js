import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import verifyDevice, { readDna, resetDevice } from '../lib/verify-device-api.js';
import lookup from '../api/public/lookup.js';
import chatgptLookup from '../api/public/chatgpt.js';
import crunchyrollLookup from '../api/public/crunchyroll.js';
import { canonicalDeviceCore, isInAppBrowser } from '../lib/browser-context.js';
import { bindingCookieName, inspectBinding } from '../lib/device-binding.js';
import { setSession } from '../lib/admin-auth.js';
import { trustedAdminBrowser } from './helpers/admin-browser.js';
import { preauthCookie } from './helpers/preauth-cookie.js';

const orderId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const trackingToken = 'test-customer-transfer-token';
const oldToken = 'old-verified-browser';
const hash = value => createHash('sha256').update(value).digest('hex');
const safari = (os, version) => `Mozilla/5.0 (iPhone; CPU iPhone OS ${os} like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/${version} Mobile/15E148 Safari/604.1`;
const ua = safari('18_2', '18.2');
const hardware = { screen: '852x393', gpu: hash('gpu:Apple GPU'), timeZone: 'Asia/Riyadh' };
const physicalSignals = { gpu: hardware.gpu, screen: hash('screen:' + hardware.screen), platform: hash('platform:ios'), dpr: hash('dpr:3.00'), cores: hash('cores:6') };
const dna = {
  hardware, physicalSignals,
  physicalCoreDna: hash(Object.keys(physicalSignals).sort().map(key => physicalSignals[key]).join('|')),
  browserDna: hash(canonicalDeviceCore(ua, hardware)),
};

function responseStub() {
  return {
    headers: {},
    status(code) { this.code = code; return this; },
    setHeader(name, value) { this.headers[name] = value; return this; },
    getHeader(name) { return this.headers[name]; },
    json(data) { this.data = data; return this; },
  };
}

function withTestEnv(t, extra = {}) {
  for (const [name, value] of Object.entries({ SUPABASE_URL: 'https://database.example', SUPABASE_SERVICE_ROLE_KEY: 'test-secret', DEVICE_BINDING_SECRET: 'test-device-binding-secret', ADMIN_SESSION_SECRET: 'test-admin-session-secret', ...extra })) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
}

test('canonical fingerprints survive browser-version and timezone updates without using location as identity', () => {
  assert.equal(canonicalDeviceCore(safari('18_1', '18.1'), hardware), canonicalDeviceCore(ua, hardware));
  assert.notEqual(canonicalDeviceCore(ua.replace('Version/18.2', 'CriOS/131.0'), hardware), canonicalDeviceCore(ua, hardware));
  assert.equal(canonicalDeviceCore(ua, { ...hardware, timeZone: 'UTC' }), canonicalDeviceCore(ua, hardware));
});

test('embedded browser verification is refused before any database or cookie write', async t => {
  withTestEnv(t);
  t.mock.method(globalThis, 'fetch', async () => assert.fail('Database access from a WebView'));
  for (const brand of ['WhatsApp', 'Telegram', 'Instagram', 'FBAN/FBIOS', 'FBAV/1', 'TikTok', 'musical.ly', 'Snapchat', 'wv']) {
    assert.equal(isInAppBrowser(ua + ' ' + brand), true);
  }
  const response = await verifyDevice({ method: 'POST', body: { token: trackingToken }, headers: { 'user-agent': ua + ' Instagram' } }, responseStub());
  assert.equal(response.code, 403);
  assert.equal(response.data.code, 'IN_APP_BROWSER');
  assert.equal(response.headers['Set-Cookie'], undefined);
});

test('an authenticated admin previews a manual order without creating a customer challenge or browser binding', async t => {
  withTestEnv(t, { SUPABASE_ANON_KEY: 'test-anon', ADMIN_EMAILS: 'admin@example.com' });
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/check_admin_owner_device')) return Response.json('trusted');
    if (path.endsWith('/check_admin_login_block')) return Response.json(false);
    assert.equal(path, '/rest/v1/orders');
    assert.equal(options.method, undefined);
    return Response.json([{ order_number: '80', product_name: 'Manual ChatGPT', locked_device_name: null }]);
  });
  const signed = responseStub();
  const trusted = trustedAdminBrowser();
  setSession(signed, { email:'admin@example.com', deviceHash:trusted.deviceHash });
  const headers = { host:'waleed.advpro.app', cookie: trusted.cookie + '; ' + signed.headers['Set-Cookie'].split(';')[0] };
  for (const [handler, body] of [[lookup, { orderNumber: '80' }], [verifyDevice, { token: trackingToken, action: 'challenge' }]]) {
    const response = responseStub();
    await handler({ method: 'POST', body, headers }, response);
    assert.equal(response.code, 200);
    assert.equal(response.data.preview, true);
    assert.equal(response.data.order.locked_device_name, null);
    assert.equal(response.data.challenge, undefined);
    assert.equal(response.headers['Set-Cookie'], undefined);
  }
});

test('paid orders awaiting assignment can transfer once, and the new browser is trusted across customer portals', async t => {
  withTestEnv(t);
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create type order_status as enum ('delivered', 'pending_assignment', 'suspended_security');
    create table customers (id uuid primary key, email text, name text);
    create table email_accounts (id uuid primary key);
    create table orders (
      id uuid primary key, store_id uuid, customer_id uuid references customers, order_number text, tracking_token text, service_type text, product_name text,
      status order_status, payment_status text, expires_at timestamptz, customer_email text, customer_phone text,
      cooldown_until timestamptz, locked_device_fingerprint_hash text, locked_device_name text,
      device_physical_signals jsonb, trusted_browser_hashes jsonb, registered_city_hash text, registered_city_name text,
      registered_country_code text, device_last_seen_at timestamptz, device_transfer_locked_until timestamptz,
      active_login_window_until timestamptz, updated_at timestamptz, free_resets_remaining integer default 1, security_strikes integer,
      acknowledged_at timestamptz, acknowledged_ip text
    );
    create table audit_logs (id bigint generated always as identity, store_id uuid, actor_type text, action text, entity_type text,
      entity_id uuid, metadata jsonb, created_at timestamptz default now());
    create table device_access_events (
      id bigint generated always as identity, occurred_at timestamptz default now(),
      order_id uuid, physical_core_hash text, browser_dna_hash text, device_name text,
      city_hash text, city_name text, country_code text, decision text, confidence numeric, ip_address inet
    );
    create table portal_activity_events (id bigint);
    create table compensation_requests (id uuid);
    create table admin_notifications (
      dedupe_key text primary key, category text, severity text, title text, message text, source text,
      entity_type text, entity_id uuid, action_tab text, action_ref_id uuid, is_read boolean,
      read_at timestamptz, updated_at timestamptz
    );
    create table public_lookup_limits (
      ip_hash text primary key, failed_attempts integer not null default 0,
      blocked_until timestamptz, updated_at timestamptz not null default now()
    );
  `);
  for (const filename of ['029_strict_browser_binding_and_reauth.sql', '032_security_cooldown_enumeration_health.sql', '034_customer_device_reset.sql',
    '037_customer_evidence_and_deep_hardening.sql', '20261129000600_customer_device_transfer_evidence.sql',
    '20261129000700_allow_pending_assignment_device_transfer.sql',
    '040_unified_order_device_reset_audit.sql',
    '041_fair_device_and_enumeration_policy.sql',
    '20261202010000_verification_input_device_transfer.sql']) {
    await db.exec(await readFile(new URL('../supabase/migrations/' + filename, import.meta.url), 'utf8'));
  }
  await db.query(`
    insert into orders (id, order_number, tracking_token, status, payment_status, expires_at, customer_phone,
      locked_device_fingerprint_hash, locked_device_name, device_bind_token_hash)
    values ($1, '80', $2, 'pending_assignment', 'paid', now() + interval '1 day', '+966 50 000 ١٢٣٤', $3, 'Old device', $4)
  `, [orderId, trackingToken, hash('old-device'), hash(oldToken)]);
  await db.query("insert into service_reauth_sessions (order_id,service_type) values ($1,'crunchyroll')", [orderId]);
  const { rows: [acl] } = await db.query("select has_function_privilege('anon', 'customer_reset_order_device(uuid,text,text,text,jsonb)', 'execute') as allowed");
  assert.equal(acl.allowed, false);

  const nonces = new Set();
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const target = new URL(url);
    const resource = target.pathname.split('/').at(-1);
    if (resource === 'take_public_rate_limit') return Response.json(true);
    if (resource === 'orders') {
      if (options.method === 'PATCH') {
        const binding = target.searchParams.get('device_bind_token_hash');
        const { rows } = binding
          ? await db.query('select id from orders where id=$1 and device_bind_token_hash=$2', [orderId, binding.slice(3)])
          : { rows: [] };
        return Response.json(rows);
      }
      assert.match(target.searchParams.get('or') || target.searchParams.get('tracking_token'), /80|test-customer-transfer-token/);
      const { rows } = await db.query('select * from orders where id = $1', [orderId]);
      return Response.json(rows);
    }
    if (resource === 'device_verification_nonces') {
      const key = options.method === 'POST' ? JSON.parse(options.body).nonce_hash : target.searchParams.get('nonce_hash').slice(3);
      if (options.method === 'POST') { nonces.add(key); return Response.json([]); }
      return Response.json(nonces.delete(key) ? [{}] : []);
    }
    if (resource === 'customer_device_reset_attempts') {
      const { rows } = await db.query('select failures from customer_device_reset_attempts where order_id=$1', [orderId]);
      return Response.json(rows);
    }
    if (resource === 'check_lookup_failure_guard') return Response.json({blocked:false});
    if (['system_settings','public_lookup_limits','check_order_enumeration_limit','record_order_security_strike'].includes(resource)) return Response.json([]);
    if (resource === 'device_access_events') {
      const event = JSON.parse(options.body);
      const { rows } = await db.query('insert into device_access_events (order_id, decision, ip_address) values ($1, $2, $3) returning id',
        [event.order_id, event.decision, event.ip_address]);
      return Response.json(rows);
    }
    assert.equal(resource, 'customer_reset_order_device');
    const args = JSON.parse(options.body);
    const { rows } = await db.query('select customer_reset_order_device($1,$2,$3,$4,$5::jsonb) as result', [
      args.p_order_id, args.p_tracking_token, args.p_verification_input, args.p_previous_binding, JSON.stringify(args.p_device),
    ]);
    return Response.json(rows[0].result);
  });

  const headers = { host: 'anime.advpro.app', 'user-agent': ua, 'x-vercel-ip-country': 'SA', 'x-forwarded-for': '192.0.2.1' };
  const challenge = async () => (await verifyDevice({ method: 'POST', headers, body: { token: trackingToken, action: 'challenge' } }, responseStub())).data.challenge;
  const reset = body => resetDevice({ method: 'POST', headers, body: { ...dna, transferConfirmed:true, ...body } }, responseStub());
  assert.equal((await reset({ order_number:'80', transferConfirmed:false })).data.code,'DEVICE_TRANSFER_CONFIRMATION_REQUIRED');
  const verify = async (extraHeaders = {}, bindAnchor = undefined, deviceDna = dna) => verifyDevice({
    method: 'POST', headers: { ...headers, ...extraHeaders },
    body: { ...deviceDna, token: trackingToken, challenge: await challenge(), bindAnchor },
  }, responseStub());
  const assertMismatch = (response, used, deviceName) => {
    assert.equal(response.code, 403);
    assert.equal(response.data.code, 'DEVICE_MISMATCH');
    assert.equal(response.data.bound_device_label, 'الجهاز والمتصفح الموثّقان');
    assert.equal(response.data.resets_used, used);
    assert.equal(response.data.resets_limit, 1);
    assert.equal(response.data.can_reset_device, used === 0);
  };
  const lookupFromNewBrowser = async (used, deviceName) => {
    for (const [lookupHandler, host, serviceType, productName] of [
      [lookup, 'advpro.app', 'digital', 'Digital subscription'],
      [crunchyrollLookup, 'anime.advpro.app', 'crunchyroll', 'Crunchyroll'],
      [chatgptLookup, 'gpt.advpro.app', 'chatgpt', 'ChatGPT'],
      [lookup, 'warranty.advpro.app', 'digital', 'Digital subscription'],
    ]) {
      await db.query('update orders set service_type=$1, product_name=$2 where id=$3', [serviceType, productName, orderId]);
      const result = await lookupHandler({
        method: 'POST', headers: { ...headers, host, cookie: preauthCookie() }, body: { orderNumber: '80' },
      }, responseStub());
      assert.equal(result.code, 200);
      assert.ok(result.data.redirectTo?.startsWith('/lt_'));
      assert.ok(!JSON.stringify(result.data).includes(trackingToken));
    }
  };
  await lookupFromNewBrowser(0, 'Old device');
  assertMismatch(await verify(), 0, 'Old device');
  await db.query("update orders set payment_status='pending' where id=$1", [orderId]);
  assert.equal((await verify()).data.can_reset_device, false);
  assert.equal((await reset({ order_number: '80', verificationInput: '1234' })).data.code, 'DEVICE_RESET_UNAVAILABLE');
  await db.query("update orders set payment_status='paid' where id=$1", [orderId]);
  const rejectedEmail = await reset({ order_number: '80', verificationInput: 'customer@example.test' });
  assert.equal(rejectedEmail.code, 400);
  assert.equal(rejectedEmail.data.code, 'VERIFICATION_INPUT_REQUIRED');
  const rejected = await reset({ order_number: '80', verificationInput: '4321' });
  assert.equal(rejected.code, 403);
  assert.equal(rejected.data.code, 'DEVICE_RESET_OWNERSHIP');
  assert.equal(rejected.data.attemptsRemaining, 4);
  assert.equal(rejected.headers['Set-Cookie'], undefined);
  const rejectedAgain = await reset({ order_number: '80', verificationInput: '5678' });
  assert.equal(rejectedAgain.data.code, 'DEVICE_RESET_OWNERSHIP');
  assert.equal(rejectedAgain.data.attemptsRemaining, 3);

  const firstChallenge = await challenge();
  const secondChallenge = await challenge();
  const attempts = await Promise.all([firstChallenge, secondChallenge].map(challenge => reset({
    tracking_token: trackingToken, challenge, verificationInput: '۱۲۳۴', handoff: true,
  })));
  assert.deepEqual(attempts.map(item => item.code).sort(), [200, 409]);
  const success = attempts.find(item => item.code === 200);
  assert.match(success.headers['Set-Cookie'], /Domain=\.advpro\.app/);
  assert.match(success.headers['Set-Cookie'], /SameSite=Lax/);
  assert.match(success.data.proof, /^\d+\.[a-f0-9]{64}$/);
  assert.equal(attempts.find(item => item.code === 409).data.code, 'DEVICE_RESET_USED');
  const { rows: [order] } = await db.query('select * from orders where id = $1', [orderId]);
  assert.equal(order.customer_device_resets_used, 1);
  assert.equal(order.free_resets_remaining, 0);
  assert.equal(order.status, 'pending_assignment');
  assert.equal(order.locked_device_fingerprint_hash, readDna({ headers, body:dna }).physicalCoreDna);
  assert.equal(inspectBinding({ headers: { cookie: bindingCookieName(orderId) + '=' + oldToken, 'x-device-bind-anchor': oldToken } }, order).ok, false);
  assert.equal(inspectBinding({ headers: { cookie: success.headers['Set-Cookie'], 'x-device-bind-anchor': success.data.bindAnchor } }, order).ok, true);
  const newCookie = success.headers['Set-Cookie'].split(';')[0];
  for (const host of ['advpro.app', 'anime.advpro.app', 'gpt.advpro.app', 'warranty.advpro.app']) {
    const verified = await verify({ host, cookie: newCookie });
    assert.equal(verified.code, 200, host);
    assert.equal(verified.data.bindAnchor, success.data.bindAnchor, host);
    assertMismatch(await verify({ host, cookie: bindingCookieName(orderId) + '=' + oldToken }, oldToken), 1, order.locked_device_name);
  }
  await lookupFromNewBrowser(1, order.locked_device_name);
  const otherHardware = { ...hardware, screen: '1024x768', timeZone: 'UTC' };
  const otherSignals = { ...physicalSignals, screen: hash('screen:' + otherHardware.screen) };
  const otherDna = {
    hardware: otherHardware,
    physicalSignals: otherSignals,
    physicalCoreDna: hash(Object.keys(otherSignals).sort().map(key => otherSignals[key]).join('|')),
    browserDna: hash(canonicalDeviceCore(ua, otherHardware)),
  };
  assertMismatch(await verify({}, undefined, otherDna), 1, order.locked_device_name);
  assert.equal((await verify({}, undefined, otherDna)).data.canRecover, true);
  assertMismatch(await verify({ 'user-agent':'Mozilla/5.0 (Windows NT 10.0) Chrome/131.0 Edg/131.0' }), 1);
  const { rows: [audit] } = await db.query('select action, metadata from audit_logs');
  assert.equal(audit.action, 'customer_device_reset');
  assert.equal(audit.metadata.order_number, '80');
  assert.equal(audit.metadata.portal, 'anime');
  assert.equal(audit.metadata.previous_device_fingerprint, hash('old-device'));
  assert.equal(audit.metadata.new_device_fingerprint, readDna({ headers, body:dna }).physicalCoreDna);
  assert.equal(audit.metadata.reset_used, true);
  assert.ok(audit.metadata.reset_at);
  assert.equal((await db.query("select count(*)::int as count from device_access_events where decision='customer_device_reset'")).rows[0].count, 1);
  const evidence = await db.query("select event_type, event_title_ar, is_violation from customer_evidence_logs where event_type='DEVICE_RESET_USED' and source_ref like 'device_access_events:%'");
  assert.deepEqual(evidence.rows, [{ event_type: 'DEVICE_RESET_USED', event_title_ar: 'استخدام فرصة نقل الجهاز الوحيدة 1/1', is_violation: false }]);
  const blockedEvidence = await db.query("select ip_address from customer_evidence_logs where event_type='DEVICE_MISMATCH_BLOCKED' limit 1");
  assert.equal(blockedEvidence.rows[0].ip_address, '192.0.2.1');
  const mismatchEvidence = await db.query("select is_violation, count(*)::int as count from customer_evidence_logs where event_type='DEVICE_MISMATCH_BLOCKED' group by is_violation");
  assert.ok(mismatchEvidence.rows.some(row => row.is_violation === false && row.count > 0));
  assert.ok(mismatchEvidence.rows.some(row => row.is_violation === true && row.count > 0));
  const ignoredStrike = await db.query("select * from record_order_security_strike($1,'BROWSER_LOGIN_BLOCKED','{}'::jsonb)", [orderId]);
  assert.equal(ignoredStrike.rows[0].recorded, false);
  const validStrike = await db.query("select * from record_order_security_strike($1,'DEVICE_MISMATCH','{\"hardware_mismatch\":true,\"reset_used\":true}'::jsonb)", [orderId]);
  assert.equal(validStrike.rows[0].recorded, true);
  assert.ok((await db.query('select closed_at from service_reauth_sessions')).rows[0].closed_at);
  await db.query('select admin_reset_order_device($1, true)', [orderId]);
  assert.equal((await db.query('select customer_device_resets_used from orders')).rows[0].customer_device_resets_used, 0);

  headers['x-forwarded-for'] = '192.0.2.2';
  await db.query("update orders set customer_phone=null, locked_device_fingerprint_hash=$1, device_bind_token_hash=$2 where id=$3", [
    hash('old-device'), hash(oldToken), orderId,
  ]);
  const missingProof = await reset({ order_number: '80' });
  assert.equal(missingProof.code, 400);
  assert.equal(missingProof.data.code, 'VERIFICATION_INPUT_REQUIRED');
  const legacyTransfer = await verifyDevice({
    method: 'POST', headers,
    body: { token: trackingToken, action: 'transfer-code' },
  }, responseStub());
  assert.equal(legacyTransfer.code, 400);

  await db.query(`update orders set customer_phone='+966 50 000 ١٢٣٤', payment_status='paid',
    status='pending_assignment', expires_at=now()+interval '1 day', cooldown_until=null,
    locked_device_fingerprint_hash=$1, device_bind_token_hash=$2,
    customer_device_resets_used=0, free_resets_remaining=1 where id=$3`, [hash('old-device'), hash(oldToken), orderId]);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const incorrect = await reset({ order_number: '80', verificationInput: '9999' });
    assert.equal(incorrect.code, 403);
    assert.equal(incorrect.data.code, 'DEVICE_RESET_OWNERSHIP');
    assert.equal(incorrect.data.attemptsRemaining, 4 - attempt);
  }
  const limited = await reset({ order_number: '80', verificationInput: '1234' });
  assert.equal(limited.code, 429);
  assert.equal(limited.data.code, 'DEVICE_RESET_RATE_LIMITED');
  assert.equal(limited.headers['Retry-After'], '900');
});

test('a transfer link expires at ten minutes and cannot follow a changed binding', async t=>{
  withTestEnv(t);
  const {transferLink,validTransfer,transferId}=await import('../lib/transfer-link.js');
  const order={id:orderId,device_bind_token_hash:hash(oldToken)};
  const now=Date.now(),ticket=transferLink(order,now);
  assert.equal(transferId(ticket,now),orderId);
  assert.equal(validTransfer(order,ticket,now+599999),true);
  assert.equal(validTransfer(order,ticket,now+600000),false);
  assert.equal(validTransfer({...order,device_bind_token_hash:hash('new')},ticket,now),false);
  assert.equal(validTransfer(order,ticket.replace(String(now+600000),String(now+500000)),now),false);
  assert.equal(transferLink({id:orderId}),null);
  assert.equal(ticket.includes(trackingToken),false);
});

test('expired orders retain only a date per numeric reference after deletion', async t=>{
  const db=new PGlite();
  t.after(()=>db.close());
  await db.exec(`create role anon;create role authenticated;create role service_role;
    create table orders(order_number text,reference_id text,salla_reference_id text,salla_order_id text,
      status text,payment_status text,expires_at timestamptz);`);
  await db.exec(await readFile(new URL('../supabase/migrations/20261221150000_order_expiry_receipts.sql',import.meta.url),'utf8'));
  await db.exec(`insert into orders values
    ('#123456','123456','234567','345678','expired','paid',now()-interval '8 days'),
    ('999999',null,null,null,'active','paid',now()+interval '8 days');
    delete from orders;`);
  const {rows}=await db.query(`select archived_order_expiry('123456') as expired, archived_order_expiry('234567') as other,
    archived_order_expiry('999999') as active, count(*) as total from order_expiry_receipts`);
  assert.ok(rows[0].expired);
  assert.deepEqual(rows[0].expired,rows[0].other);
  assert.equal(rows[0].active,null);
  assert.equal(Number(rows[0].total),3);
});

test('only the bound browser can issue a link, and the recipient needs phone verification',async t=>{
  withTestEnv(t);
  const {default:track}=await import('../api/public/track.js');
  const {createDeviceBinding}=await import('../lib/device-binding.js');
  const headers={host:'advpro.app',origin:'https://advpro.app','user-agent':ua,'x-forwarded-for':'192.0.2.1'};
  const owner=createDeviceBinding({headers},orderId);
  const order={id:orderId,order_number:'80',tracking_token:trackingToken,customer_phone:'0500001234',
    status:'delivered',payment_status:'paid',expires_at:new Date(Date.now()+86400000).toISOString(),
    locked_device_fingerprint_hash:hash('old-device'),customer_device_resets_used:0,device_bind_token_hash:owner.tokenHash};
  let commits=0;
  t.mock.method(globalThis,'fetch',async(url,opts={})=>{
    const route=new URL(url).pathname.split('/').at(-1);
    if(route==='take_public_rate_limit') return Response.json(true);
    if(route==='orders') return Response.json([order]);
    if(route==='customer_reset_order_device'){
      const body=JSON.parse(opts.body);
      assert.equal(body.p_previous_binding,owner.tokenHash);
      assert.equal(body.p_verification_input,'1234');
      order.device_bind_token_hash=body.p_device.token_hash;
      order.customer_device_resets_used=1;
      commits++;
      return Response.json('OK');
    }
    return Response.json([]);
  });
  const issue=async cookie=>{
    const res=responseStub();
    await track({method:'POST',headers:{...headers,cookie},query:{token:trackingToken,_route:'transfer-link'},body:{action:'transfer_link'}},res);
    return res;
  };
  assert.equal((await issue('')).code,403);
  const issued=await issue('advpro_device_id='+owner.cookie);
  assert.equal(issued.code,200);
  const consume=verificationInput=>resetDevice({method:'POST',headers,body:{transferTicket:issued.data.ticket,transferConfirmed:true,verificationInput}},responseStub());
  assert.equal((await consume('')).code,400);
  assert.equal(commits,0);
  assert.equal((await consume('1234')).code,200);
  assert.equal((await consume('1234')).code,410);
  assert.equal(commits,1);
});
