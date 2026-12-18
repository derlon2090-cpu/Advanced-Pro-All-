import test from 'node:test';
import assert from 'node:assert/strict';
import verify, { resetDevice } from '../lib/verify-device-api.js';
import { inspectBinding } from '../lib/device-binding.js';

const edge = version => 'Mozilla/5.0 (Windows NT 10.0) Chrome/131.0 Safari/537.36 Edg/' + version;
const token = 'test-device-tracking-1234';
async function setup(t) {
  for (const [key, value] of Object.entries({ DEVICE_BINDING_SECRET:'test-only', SUPABASE_URL:'https://example.test', SUPABASE_SERVICE_ROLE_KEY:'test' })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => old === undefined ? delete process.env[key] : process.env[key] = old);
  }
  const order = { id:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', status:'active', payment_status:'paid',
    tracking_token:token, customer_phone:'0501234567', expires_at:new Date(Date.now()+86400000).toISOString(),
    customer_device_resets_used:0, locked_device_fingerprint_hash:null, device_bind_token_hash:null };
  const headers = { host:'advpro.app', 'user-agent':edge('131.0.1'), 'x-forwarded-for':'192.0.2.10' };
  t.mock.method(globalThis, 'fetch', async (url, options={}) => {
    const path = new URL(url).pathname.split('/').pop();
    if (path === 'take_public_rate_limit') return Response.json(true);
    if (path === 'orders') {
      if (options.method === 'PATCH') {
        const patch = JSON.parse(options.body);
        assert.ok(!('customer_device_resets_used' in patch || 'free_resets_remaining' in patch));
        Object.assign(order, patch);
      }
      return Response.json([order]);
    }
    if (path === 'device_verification_nonces' || path === 'device_access_events') return Response.json([{}]);
    if (path === 'verify_order_phone_last4') return Response.json({ status:JSON.parse(options.body).p_last4 === '4567' ? 'verified' : 'invalid' });
    assert.fail(path);
  });
  async function send(body, handler = verify) {
    const res = { headers:{}, setHeader(k,v){this.headers[k]=v;return this}, status(n){this.code=n;return this}, json(v){this.data=v;return this} };
    await handler({ method:'POST', headers, body:{token, clientHints:{platform:'Windows',platformVersion:'15.0'}, ...body} }, res);
    return res;
  }
  async function visit(body={}, handler) {
    const { data } = await send({action:'challenge'});
    return send({ challenge:data.challenge, handoff:true, ...body }, handler);
  }
  const first = await visit();
  assert.equal(first.code, 200);
  const cookie = first.headers['Set-Cookie'];
  headers.cookie = cookie.split(';')[0];
  assert.ok(!JSON.stringify(first.data).includes(headers.cookie.split('=')[1].split('.')[0]));
  return { order, headers, cookie, visit };
}

test('Windows 11 Edge update accepts the signed cookie despite stale client storage', async t => {
  const { headers, visit } = await setup(t);
  headers['user-agent'] = edge('132.0.5');
  assert.equal((await visit({bindAnchor:'stale'})).data.allowed, true);
});

test('IP, screen, zoom and GPU changes cannot block a signed device', async t => {
  const { headers, visit } = await setup(t);
  headers['x-forwarded-for'] = '192.0.2.90';
  assert.equal((await visit({hardware:{screen:'800x600',gpu:'changed',dpr:2}})).code, 200);
});

test('root and anime share the cookie, including on direct details requests', async t => {
  const { headers, cookie, visit, order } = await setup(t);
  for (const part of ['advpro_device_id=', 'Domain=.advpro.app','Secure','HttpOnly','Path=/','SameSite=Lax','Max-Age=31536000']) assert.ok(cookie.includes(part));
  headers.host = 'anime.advpro.app';
  assert.equal(inspectBinding({headers},order).ok,true);
  assert.equal((await visit()).code,200);
  headers.cookie += '0';
  assert.equal(inspectBinding({headers},order).ok,false);
});

test('iOS Safari cannot recover a Windows Edge order even with digits', async t => {
  const { headers, visit } = await setup(t);
  delete headers.cookie;
  headers['user-agent'] = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Version/18.0 Mobile Safari/604.1';
  const result = await visit({phoneLast4:'4567',clientHints:{}});
  assert.equal(result.code,403);
  assert.equal(result.data.code,'DEVICE_MISMATCH');
  assert.equal(result.data.canRecover,false);
  assert.equal(result.data.canTransfer,true);
  assert.equal(result.data.currentDeviceSummary,'iOS 18 • Safari');
});

test('missing cookie requires ownership and preserves even exhausted transfer credit', async t => {
  const { headers, order, visit } = await setup(t);
  const old = headers.cookie;
  delete headers.cookie;
  const prompt = await visit();
  assert.equal(prompt.data.canRecover,true);
  assert.equal(prompt.data.canTransfer,false);
  assert.equal(prompt.data.trustedDeviceSummary,'Windows 11 • Edge');
  assert.equal(prompt.data.currentDeviceSummary,prompt.data.trustedDeviceSummary);
  assert.equal((await visit({transferConfirmed:true,verificationInput:'4567'},resetDevice)).code,409);
  assert.equal((await visit({phoneLast4:'0000'})).code,401);
  assert.equal(order.customer_device_resets_used,0);
  order.customer_device_resets_used = 1;
  const result = await visit({phoneLast4:'4567'});
  assert.equal(result.code,200);
  assert.ok(result.data.proof);
  assert.equal(order.customer_device_resets_used,1);
  assert.equal(inspectBinding({headers:{cookie:old}},order).ok,false);
  headers.cookie = result.headers['Set-Cookie'].split(';')[0];
  assert.equal((await visit()).code,200);
});

test('legacy fingerprint-only order upgrades after verification without a transfer', async t => {
  const { order, headers, visit } = await setup(t);
  delete headers.cookie;
  order.device_bind_token_hash = null;
  order.locked_device_fingerprint_hash = 'f'.repeat(64);
  assert.equal((await visit()).code,403);
  assert.equal((await visit({phoneLast4:'4567'})).code,200);
  assert.ok(order.device_bind_token_hash);
  assert.equal(order.customer_device_resets_used,0);
});
