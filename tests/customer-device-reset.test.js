import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import verifyDevice, { resetDevice } from '../lib/verify-device-api.js';
import lookup from '../api/public/lookup.js';
import { canonicalDeviceCore, isInAppBrowser } from '../lib/browser-context.js';
import { bindingCookieName, inspectBinding } from '../lib/device-binding.js';
import { setSession } from '../lib/admin-auth.js';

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
  for (const [name, value] of Object.entries({ SUPABASE_URL: 'https://database.example', SUPABASE_SERVICE_ROLE_KEY: 'test-secret', ...extra })) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
}

test('canonical fingerprints survive iOS and Safari updates while identifying browser family', () => {
  assert.equal(canonicalDeviceCore(safari('18_1', '18.1'), hardware), canonicalDeviceCore(ua, hardware));
  assert.notEqual(canonicalDeviceCore(ua.replace('Version/18.2', 'CriOS/131.0'), hardware), canonicalDeviceCore(ua, hardware));
  assert.notEqual(canonicalDeviceCore(ua, { ...hardware, timeZone: 'UTC' }), canonicalDeviceCore(ua, hardware));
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

test('an authenticated admin previews a manual order without a challenge, binding, or cookie', async t => {
  withTestEnv(t, { SUPABASE_ANON_KEY: 'test-anon', ADMIN_EMAILS: 'admin@example.com' });
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/check_admin_owner_device')) return Response.json('unclaimed');
    if (path.endsWith('/check_admin_login_block')) return Response.json(false);
    assert.equal(path, '/rest/v1/orders');
    assert.equal(options.method, undefined);
    return Response.json([{ order_number: '80', product_name: 'Manual ChatGPT', locked_device_name: null }]);
  });
  const signed = responseStub();
  setSession(signed, { email: 'admin@example.com', deviceHash: 'a'.repeat(64) });
  const headers = { host: 'waleed.advpro.app', cookie: signed.headers['Set-Cookie'].split(';')[0] };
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

test('reset endpoint verifies ownership and atomically consumes the transfer and replaces the binding', async t => {
  withTestEnv(t);
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create type order_status as enum ('delivered', 'suspended_security');
    create table customers (id uuid primary key, email text);
    create table email_accounts (id uuid primary key);
    create table orders (
      id uuid primary key, store_id uuid, customer_id uuid references customers, order_number text, tracking_token text,
      status order_status, payment_status text, expires_at timestamptz, customer_email text, customer_phone text,
      cooldown_until timestamptz, locked_device_fingerprint_hash text, locked_device_name text,
      device_physical_signals jsonb, trusted_browser_hashes jsonb, registered_city_hash text, registered_city_name text,
      registered_country_code text, device_last_seen_at timestamptz, device_transfer_locked_until timestamptz,
      active_login_window_until timestamptz, updated_at timestamptz, free_resets_remaining integer default 1, security_strikes integer
    );
    create table audit_logs (store_id uuid, actor_type text, action text, entity_type text, entity_id uuid, metadata jsonb);
    create table device_access_events (
      order_id uuid, physical_core_hash text, browser_dna_hash text, device_name text,
      city_hash text, city_name text, country_code text, decision text, confidence numeric
    );
  `);
  for (const filename of ['029_strict_browser_binding_and_reauth.sql', '034_customer_device_reset.sql']) {
    await db.exec(await readFile(new URL('../supabase/migrations/' + filename, import.meta.url), 'utf8'));
  }
  await db.query(`
    insert into orders (id, order_number, tracking_token, status, payment_status, expires_at, customer_phone,
      locked_device_fingerprint_hash, locked_device_name, device_bind_token_hash)
    values ($1, '80', $2, 'delivered', 'paid', now() + interval '1 day', '+966 50 000 ١٢٣٤', $3, 'Old device', $4)
  `, [orderId, trackingToken, hash('old-device'), hash(oldToken)]);
  await db.query("insert into service_reauth_sessions (order_id,service_type) values ($1,'crunchyroll')", [orderId]);
  const { rows: [acl] } = await db.query("select has_function_privilege('anon', 'customer_reset_order_device(uuid,text,text,boolean,text,jsonb)', 'execute') as allowed");
  assert.equal(acl.allowed, false);

  const nonces = new Set();
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const target = new URL(url);
    const resource = target.pathname.split('/').at(-1);
    if (resource === 'orders') {
      assert.match(target.searchParams.get('or') || target.searchParams.get('tracking_token'), /80|test-customer-transfer-token/);
      const { rows } = await db.query('select * from orders where id = $1', [orderId]);
      return Response.json(rows);
    }
    if (resource === 'device_verification_nonces') {
      const key = options.method === 'POST' ? JSON.parse(options.body).nonce_hash : target.searchParams.get('nonce_hash').slice(3);
      if (options.method === 'POST') { nonces.add(key); return Response.json([]); }
      return Response.json(nonces.delete(key) ? [{}] : []);
    }
    assert.equal(resource, 'customer_reset_order_device');
    const args = JSON.parse(options.body);
    const { rows } = await db.query('select customer_reset_order_device($1,$2,$3,$4,$5,$6::jsonb) as result', [
      args.p_order_id, args.p_tracking_token, args.p_owner_proof, args.p_transfer_authorized, args.p_previous_binding, JSON.stringify(args.p_device),
    ]);
    return Response.json(rows[0].result);
  });

  const headers = { host: 'anime.advpro.app', 'user-agent': ua, 'x-vercel-ip-country': 'SA' };
  const challenge = async () => (await verifyDevice({ method: 'POST', headers, body: { token: trackingToken, action: 'challenge' } }, responseStub())).data.challenge;
  const reset = body => resetDevice({ method: 'POST', headers, body: { ...dna, ...body } }, responseStub());
  const rejected = await reset({ order_number: '80', ownerProof: '4321' });
  assert.equal(rejected.code, 403);
  assert.equal(rejected.data.code, 'DEVICE_RESET_OWNERSHIP');
  assert.equal(rejected.headers['Set-Cookie'], undefined);

  const firstChallenge = await challenge();
  const secondChallenge = await challenge();
  const attempts = await Promise.all([firstChallenge, secondChallenge].map(challenge => reset({
    tracking_token: trackingToken, challenge, ownerProof: '۱۲۳۴', handoff: true,
  })));
  assert.deepEqual(attempts.map(item => item.code).sort(), [200, 409]);
  const success = attempts.find(item => item.code === 200);
  assert.match(success.headers['Set-Cookie'], /Domain=\.advpro\.app/);
  assert.match(success.data.proof, /^\d+\.[a-f0-9]{64}$/);
  assert.equal(attempts.find(item => item.code === 409).data.code, 'DEVICE_RESET_USED');
  const { rows: [order] } = await db.query('select * from orders where id = $1', [orderId]);
  assert.equal(order.customer_device_resets_used, 1);
  assert.equal(order.free_resets_remaining, 0);
  assert.equal(order.locked_device_fingerprint_hash, dna.physicalCoreDna);
  assert.equal(inspectBinding({ headers: { cookie: bindingCookieName(orderId) + '=' + oldToken, 'x-device-bind-anchor': oldToken } }, order).ok, false);
  assert.equal(inspectBinding({ headers: { cookie: success.headers['Set-Cookie'], 'x-device-bind-anchor': success.data.bindAnchor } }, order).ok, true);
  assert.equal((await db.query('select action from audit_logs')).rows[0].action, 'customer_device_reset');
  assert.equal((await db.query('select decision from device_access_events')).rows[0].decision, 'customer_device_reset');
  assert.ok((await db.query('select closed_at from service_reauth_sessions')).rows[0].closed_at);
  await db.query('select admin_reset_order_device($1, true)', [orderId]);
  assert.equal((await db.query('select customer_device_resets_used from orders')).rows[0].customer_device_resets_used, 0);

  await db.query("update orders set customer_phone=null, locked_device_fingerprint_hash=$1, device_bind_token_hash=$2 where id=$3", [
    hash('old-device'), hash(oldToken), orderId,
  ]);
  const missingProof = await reset({ order_number: '80' });
  assert.equal(missingProof.data.code, 'DEVICE_RESET_TRANSFER_REQUIRED');
  const code = await verifyDevice({
    method: 'POST',
    headers: { ...headers, cookie: bindingCookieName(orderId) + '=' + oldToken },
    body: { token: trackingToken, action: 'transfer-code', bindAnchor: oldToken },
  }, responseStub());
  assert.equal(code.code, 200);
  const noContactTransfer = await reset({ order_number: '80', transferCode: code.data.transferCode });
  assert.equal(noContactTransfer.code, 200);
});
