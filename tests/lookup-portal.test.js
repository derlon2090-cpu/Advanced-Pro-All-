import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { normalizeOrderNumber } from '../lib/order-number.js';
import { bindingError } from '../lib/device-binding.js';
import lookup from '../api/public/lookup.js';
import { preauthCookie } from './helpers/preauth-cookie.js';

test('lookup accepts copied Salla text and Arabic or Persian digits', () => {
  assert.equal(normalizeOrderNumber('طلب #١٩٤٨٢٠١١ من سلة'), '19482011');
  assert.equal(normalizeOrderNumber('  # ۱۹۴۸۲۰۱۱  '), '19482011');
  assert.equal(normalizeOrderNumber('رقم الطلب: 1948 2011'), '19482011');
});

test('device mismatch sends only safe summaries and transfer eligibility', async () => {
  const order = {
    order_number: '#19482011', locked_os_name: 'Windows 11', locked_device_name: 'owner@example.com',
    customer_phone: '0551234567', customer_email: 'owner@example.com', locked_device_fingerprint_hash: 'sensitive-hash',
    status: 'active', payment_status: 'paid', expires_at: new Date(Date.now() + 86400000).toISOString(),
    customer_device_resets_used: 0, cooldown_until: null,
  };
  let payload;
  const response = { status() { return this; }, setHeader() { return this; }, json(value) { payload = value; return value; } };
  await bindingError(response, order);
  assert.equal(payload.canTransfer, true);
  assert.equal(payload.transferRemaining, 1);
  assert.equal(payload.orderRef, '19482011');
  assert.equal(payload.trustedDeviceSummary, 'Windows 11');
  assert.equal(payload.currentDeviceSummary, 'جهازك الحالي');
  for (const secret of [order.customer_phone, order.customer_email, order.locked_device_fingerprint_hash]) assert.ok(!JSON.stringify(payload).includes(secret));
  order.customer_device_resets_used = 1;
  await bindingError(response, order);
  assert.equal(payload.canTransfer, false);
  assert.equal(payload.transferRemaining, 0);
});

test('public health checks the orders database without depending on mail or edge radar', async context => {
  for (const [key, value] of Object.entries({ SUPABASE_URL:'https://database.example', SUPABASE_SERVICE_ROLE_KEY:'test-key' })) {
    const previous = process.env[key];
    process.env[key] = value;
    context.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  context.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    if (url.pathname.endsWith('/orders')) return Response.json([{ id:'order' }]);
    assert.fail(`Unexpected health route: ${url.pathname}`);
  });
  const response = { status(code) { this.statusCode=code; return this; }, setHeader() { return this; }, json(data) { this.body=data; return this; } };
  await lookup({ method:'GET', headers:{ host:'advpro.app' }, query:{ _route:'health' } }, response);
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.status, 'operational');
  assert.deepEqual(response.body.components, { portal:'operational', database:'operational' });
  assert.deepEqual(Object.keys(response.body).sort(), ['checkedAt','components','status']);
});

test('fifth failed lookup returns a real 429 and Retry-After countdown', async context => {
  const environment = { SUPABASE_URL:'https://database.example', SUPABASE_SERVICE_ROLE_KEY:'test-key', DEVICE_BINDING_SECRET:'lookup-test-secret', SALLA_WEBHOOK_SECRET:'test-secret', SALLA_ACCESS_TOKEN:'test-token' };
  for (const [key, value] of Object.entries(environment)) {
    const previous = process.env[key];
    process.env[key] = value;
    context.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  let state = { failed_attempts:0, blocked_until:null, updated_at:null };
  const lookupHashes = new Set();
  context.mock.method(globalThis, 'fetch', async (input, options = {}) => {
    const url = new URL(input);
    if (url.hostname === 'api.salla.dev') return url.pathname.endsWith('/orders')
      ? Response.json({ data:[] }) : Response.json({}, { status:404 });
    if (url.pathname.endsWith('/system_settings')) return Response.json([]);
    if (url.pathname.endsWith('/public_lookup_limits')) {
      if (options.method === 'POST') { state = JSON.parse(options.body); return Response.json([]); }
      lookupHashes.add(url.searchParams.get('ip_hash'));
      return Response.json([state]);
    }
    if (url.pathname.endsWith('/check_order_enumeration_limit')) return Response.json([{ allowed:true }]);
    if (url.pathname.endsWith('/orders')) return Response.json([]);
    if (url.pathname.endsWith('/admin_notifications')) return Response.json([]);
    assert.fail(`Unexpected route: ${url.pathname}`);
  });
  const submit = orderNumber => {
    const response = { headers:{}, status(code) { this.statusCode = code; return this; }, setHeader(key,value) { this.headers[key] = value; return this; }, json(data) { this.body = data; return this; } };
    return lookup({ method:'POST', headers:{ host:'advpro.app', cookie:preauthCookie() }, socket:{ remoteAddress:'192.0.2.10' }, body:{ orderNumber } }, response).then(() => response);
  };
  for (let attempt = 1; attempt < 5; attempt++) assert.equal((await submit(String(19482010 + attempt))).statusCode, 404);
  const blocked = await submit('19482015');
  assert.equal(blocked.statusCode, 429);
  assert.ok(Number(blocked.headers['Retry-After']) > 0);
  assert.equal(blocked.body.code, 'RATE_LIMITED');
  assert.equal((await submit('19482016')).statusCode, 429);
  assert.equal(lookupHashes.size, 1, 'different order numbers share the same IP lockout');
});

test('compact footer, four digit transfer, and information pages are built', async () => {
  const [home, lookupSource, progress, transfer, footer, status, privacy, terms, support] = await Promise.all([
    readFile(new URL('../public/home.html', import.meta.url), 'utf8'),
    readFile(new URL('../ui/single-order-home.html', import.meta.url), 'utf8'),
    readFile(new URL('../ui/order-progress.html', import.meta.url), 'utf8'),
    readFile(new URL('../lib/order-progress.js', import.meta.url), 'utf8'),
    readFile(new URL('../ui/lookup-footer.html', import.meta.url), 'utf8'),
    ...['status','privacy-security','terms-warranty','support'].map(name => readFile(new URL(`../public/${name}.html`, import.meta.url), 'utf8')),
  ]);
  assert.match(home, /data-state="loading"/);
  assert.match(home, /id="lookupTracker"/);
  assert.ok(home.indexOf('.portal-nav {') < home.indexOf('<body>'), 'lookup styles must load before the first paint');
  assert.match(lookupSource, /جاري فتح البوابة/);
  assert.match(progress, /data-device-compare/);
  assert.equal((progress.match(/data-transfer-digit/g) || []).length, 4);
  assert.match(transfer, /form\.requestSubmit\?\.\(\)/);
  assert.match(footer, /class="footer-row"/);
  assert.doesNotMatch(footer, /footer-grid|Visa|Apple Pay/);
  assert.match(status, /data-health-result/);
  assert.match(privacy, /id="privacy"/);
  assert.match(terms, /id="warranty"/);
  assert.match(support, /data-support-whatsapp/);
});
