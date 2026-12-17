import test from 'node:test';
import assert from 'node:assert/strict';
import verifyDevice from '../lib/verify-device-api.js';
import { detailsBinding, inspectBinding } from '../lib/device-binding.js';
import { issueLookupTicket } from '../lib/lookup-ticket.js';

test('the shared cookie verifies across all portals and repairs missing or stale local anchors', async t => {
  const token = 'fixture-autobind-order-0001';
  const order = { id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', status: 'delivered', customer_phone: '0501231234', locked_device_fingerprint_hash: null, device_bind_token_hash: null, acknowledged_at: null };
  const usedNonces = new Set();
  let bindingWrites = 0;
  let strikeCalls = 0;
  let resetMigrationAvailable = true;
  const previousUrl = process.env.SUPABASE_URL;
  const previousSecret = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const previousBindingSecret = process.env.DEVICE_BINDING_SECRET;
  process.env.SUPABASE_URL = 'https://db.example.test';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'fixture-test-secret';
  process.env.DEVICE_BINDING_SECRET = 'fixture-device-binding-secret';
  t.after(() => {
    if (previousUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = previousUrl;
    if (previousSecret === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = previousSecret;
    if (previousBindingSecret === undefined) delete process.env.DEVICE_BINDING_SECRET;
    else process.env.DEVICE_BINDING_SECRET = previousBindingSecret;
  });
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const requestUrl = new URL(url);
    const table = requestUrl.pathname.split('/').at(-1);
    const method = options.method || 'GET';
    if (table === 'take_public_rate_limit') return Response.json(true);
    if (table === 'orders' && method === 'GET') {
      assert.equal(requestUrl.searchParams.get('tracking_token'), 'eq.' + token);
      if (!resetMigrationAvailable && requestUrl.searchParams.get('select').includes('customer_device_resets_used')) {
        return Response.json({ code: '42703' }, { status: 400 });
      }
      return Response.json([order]);
    }
    if (table === 'orders' && method === 'PATCH') {
      const patch = JSON.parse(options.body);
      if (patch.device_bind_token_hash) {
        assert.equal(requestUrl.searchParams.get('locked_device_fingerprint_hash'), 'is.null');
        assert.equal(requestUrl.searchParams.get('device_bind_token_hash'), 'is.null');
        assert.equal(order.locked_device_fingerprint_hash, null);
        bindingWrites++;
      }
      Object.assign(order, patch);
      return Response.json([order]);
    }
    if (table === 'claim_order_first_device' && method === 'POST') {
      const claim = JSON.parse(options.body);
      if (claim.p_phone_last4 !== '1234') return Response.json({code:'PHONE_LAST4_INVALID',attempts_remaining:4});
      if (order.device_bind_token_hash) return Response.json({code:'ALREADY_BOUND'});
      bindingWrites++;
      Object.assign(order, {
        device_bind_token_hash:claim.p_device.token_hash,
        locked_device_fingerprint_hash:claim.p_device.physical_hash,
        locked_browser_fingerprint_hash:claim.p_device.browser_hash,
        locked_device_name:claim.p_device.name,
        locked_browser_family:claim.p_device.browser_family,
        locked_os_name:claim.p_device.os,
        trusted_browser_hashes:[claim.p_device.browser_hash],
      });
      return Response.json({code:'OK'});
    }
    if (table === 'device_verification_nonces' && method === 'POST') return Response.json([]);
    if (table === 'device_verification_nonces' && method === 'PATCH') {
      const nonce = requestUrl.searchParams.get('nonce_hash');
      if (usedNonces.has(nonce)) return Response.json([]);
      usedNonces.add(nonce);
      return Response.json([{}]);
    }
    if (table === 'device_access_events') return Response.json([]);
    if (table === 'record_order_security_strike') { strikeCalls++; return Response.json([]); }
    assert.fail('Unexpected test request '+url);
  });
  const ticket = issueLookupTicket({ headers: {} }, token);
  const request = async (body, cookie = '', host = 'advpro.app', presentedToken = ticket) => {
    const response = {
      headers: {},
      status(code) { this.code = code; return this; },
      setHeader(name, value) { this.headers[name] = value; return this; },
      json(data) { this.data = data; return this; },
    };
    return verifyDevice({ method: 'POST', body: { token: presentedToken, ...body }, headers: { host, cookie, 'x-forwarded-for': '192.0.2.12', 'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/131.0' } }, response);
  };
  const physical = 'a'.repeat(64), browser = 'b'.repeat(64);
  const dna = { physicalCoreDna: physical, browserDna: browser, physicalSignals: Object.fromEntries(['gpu','screen','platform','dpr','cores'].map(key => [key, physical])) };
  const verify = async (signals, cookie = '', host = 'advpro.app', presentedToken = ticket) => {
    const challenge = await request({action:'challenge'}, cookie, host, presentedToken);
    assert.equal(challenge.code, 200);
    assert.equal(challenge.data.trackingToken, undefined);
    return request({ ...signals, action:'verify', challenge:challenge.data.challenge }, cookie, host, presentedToken);
  };

  const unauthenticated = await verify({ ...dna, handoff: true }, '', 'advpro.app', token);
  assert.equal(unauthenticated.code, 403);
  assert.equal(unauthenticated.data.code, 'FIRST_BIND_PHONE_REQUIRED');
  assert.equal(order.device_bind_token_hash, null);
  const first = await verify({ ...dna, handoff: true });
  assert.equal(first.code, 200);
  assert.equal(first.data.state, 'registered');
  assert.equal(first.data.trackingToken, token);
  assert.equal(order.locked_device_fingerprint_hash, physical);
  assert.equal(order.acknowledged_at, null);
  assert.match(first.headers['Set-Cookie'], /HttpOnly; Secure; SameSite=Strict; Domain=\.advpro\.app/);
  const cookie = first.headers['Set-Cookie'].split(';')[0];
  assert.equal(inspectBinding({headers:{cookie, 'x-device-bind-anchor':first.data.bindAnchor}}, order).ok, true);
  const recordedAt = order.acknowledged_at;
  assert.match(first.data.proof, /^\d+\.[a-f0-9]{64}$/);
  const resume = (proof, deviceCookie = cookie) => request({ action: 'resume', proof }, deviceCookie, 'gpt.advpro.app');
  const resumed = await resume(first.data.proof);
  assert.equal(resumed.code, 200);
  assert.equal(resumed.data.trackingToken, token);
  assert.equal(resumed.data.bindAnchor, first.data.bindAnchor);
  const receivedHeaders = {};
  const detailsResponse = { setHeader(name, value) { receivedHeaders[name] = value; } };
  const detailsRequest = { method: 'GET', headers: { cookie, 'x-order-details-proof':first.data.proof } };
  assert.equal(detailsBinding(detailsRequest, detailsResponse, order).ok, true);
  assert.equal(receivedHeaders['x-device-bind-anchor'], first.data.bindAnchor);
  assert.ok(detailsBinding({ ...detailsRequest, headers: { ...detailsRequest.headers, cookie:'' } }, detailsResponse, order).handoffRejected);
  assert.equal(detailsBinding({ ...detailsRequest, method:'POST' }, detailsResponse, order).ok, false);
  assert.equal((await resume(first.data.proof, '')).code, 403);
  assert.equal((await resume(first.data.proof.replace(/[a-f0-9]$/, tail => tail === '0' ? '1' : '0'))).code, 403);

  for (const host of ['anime.advpro.app', 'gpt.advpro.app', 'warranty.advpro.app']) {
    resetMigrationAvailable = host !== 'warranty.advpro.app';
    const returning = await verify({ ...dna, bindAnchor: 'stale-anchor' }, 'ap_bind_aaaaaaaabbbbcccc=old; ' + cookie, host);
    assert.equal(returning.code, 200, host);
    assert.equal(returning.data.state, 'trusted_strict_browser', host);
    assert.equal(returning.data.trackingToken, token, host);
    assert.equal(returning.data.bindAnchor, first.data.bindAnchor, host);
  }
  resetMigrationAvailable = true;
  assert.equal(order.acknowledged_at, recordedAt);

  order.cooldown_until = new Date(Date.now() + 60 * 60_000).toISOString();
  assert.equal((await verify(dna, cookie)).code, 200);
  assert.equal(order.cooldown_until, null);
  order.cooldown_until = new Date(Date.now() + 60 * 60_000).toISOString();
  const blockedChallenge = await request({ action: 'challenge' }, '');
  assert.equal(blockedChallenge.code, 403);
  assert.equal(blockedChallenge.data.code, 'SECURITY_COOLDOWN');
  const repairChallenge = await request({ action: 'challenge', bindAnchor: first.data.bindAnchor }, '');
  assert.equal(repairChallenge.code, 200);
  const repaired = await request({ ...dna, action: 'verify', bindAnchor: first.data.bindAnchor,
    challenge: repairChallenge.data.challenge }, '');
  assert.equal(repaired.code, 200);
  assert.equal(repaired.data.state, 'trusted_strict_browser');
  assert.ok(repaired.headers['Set-Cookie']);
  assert.equal(order.cooldown_until, null);
  order.cooldown_until = null;

  const secondBrowser = await verify(dna, '', 'anime.advpro.app');
  assert.equal(secondBrowser.code, 403);
  assert.equal(secondBrowser.data.code, 'DEVICE_MISMATCH');
  assert.deepEqual(secondBrowser.data.verified_device, { device: 'Windows 10/11', browser: 'Chrome' });
  assert.equal(secondBrowser.data.locked_device_name, undefined);
  assert.equal(secondBrowser.data.trackingToken, undefined);
  assert.equal(secondBrowser.headers['Set-Cookie'], undefined);
  const changedSignal = await verify({ ...dna, physicalCoreDna:'d'.repeat(64) }, cookie, 'warranty.advpro.app');
  assert.equal(changedSignal.code, 200);
  order.customer_device_resets_used = 1;
  order.locked_os_name = 'custom private label';
  order.locked_browser_family = 'unrecognized browser';
  const secondDevice = await verify({ ...dna, physicalCoreDna:'d'.repeat(64) }, '', 'warranty.advpro.app');
  assert.equal(secondDevice.code, 403);
  assert.equal(secondDevice.data.code, 'DEVICE_MISMATCH');
  assert.deepEqual(secondDevice.data.verified_device, { device: null, browser: null });
  assert.equal(strikeCalls, 0);
  assert.equal(bindingWrites, 1);
  assert.equal((await request({ action:'transfer' })).code, 400);
  t.mock.method(Date, 'now', () => Number(first.data.proof.split('.')[0]) * 1000);
  assert.equal((await resume(first.data.proof)).code, 403);
});
