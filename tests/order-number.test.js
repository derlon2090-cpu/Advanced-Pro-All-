import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeOrderNumber } from '../lib/order-number.js';
import lookup from '../api/public/lookup.js';
import chatgpt from '../api/public/chatgpt.js';
import crunchyroll from '../api/public/crunchyroll.js';
import { preauthCookie } from './helpers/preauth-cookie.js';

test('normalizeOrderNumber accepts hashes, Arabic digits, and pasted order text', () => {
  assert.equal(normalizeOrderNumber('#123456'), '123456');
  assert.equal(normalizeOrderNumber('123456'), '123456');
  assert.equal(normalizeOrderNumber('١٢٣٤٥٦'), '123456');
  assert.equal(normalizeOrderNumber('طلب #123456'), '123456');
});

test('public lookup distinguishes unregistered, pending and traceable orders using the portal registry', async context => {
  const environment = {
    SUPABASE_URL: 'https://database.example',
    SUPABASE_SERVICE_ROLE_KEY: 'test-key',
    DEVICE_BINDING_SECRET: 'test-device-binding-secret',
    SALLA_ACCESS_TOKEN: 'unused-test-token',
    SALLA_WEBHOOK_SECRET: 'test-secret',
  };
  for (const [name, value] of Object.entries(environment)) {
    const previous = process.env[name];
    context.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
    process.env[name] = value;
  }
  let rows = [], databaseStatus = 200, failures = 0;
  const calls = [];
  context.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    if (url.hostname === 'api.salla.dev') return url.pathname.endsWith('/orders')
      ? Response.json({ data:[] }) : Response.json({}, { status:404 });
    calls.push(url);
    assert.equal(url.origin, environment.SUPABASE_URL);
    if (url.pathname.endsWith('/system_settings')) return Response.json([]);
    if (url.pathname.endsWith('/check_lookup_failure_guard')) {
      if (JSON.parse(options.body).p_record) failures += 1;
      return Response.json({ blocked:false });
    }
    if (url.pathname.endsWith('/check_order_enumeration_limit')) return Response.json([{ allowed:true }]);
    if (url.pathname.endsWith('/take_public_rate_limit')) return Response.json(true);
    if (url.pathname.endsWith('/orders')) {
      if (options.method === 'PATCH') {
        const change=JSON.parse(options.body);
        if (change.tracking_token && rows[0]) {
          rows[0].tracking_token=change.tracking_token;
          return Response.json([{tracking_token:change.tracking_token}]);
        }
        return new Response(null, { status: 204 });
      }
      assert.match(url.searchParams.get('or'), /salla_order_id\.eq\.123456/);
      return Response.json(rows, { status: databaseStatus });
    }
    assert.fail('Unexpected lookup route');
  });
  async function submit(orderNumber = '#١٢٣٤٥٦', handler = lookup) {
    const response = {
      status(code) { this.statusCode = code; return this; },
      setHeader() { return this; },
      json(data) { return data; },
    };
    const result = await handler({ method: 'POST', headers: { host:'advpro.app', cookie:preauthCookie() }, query: { _route: 'access' }, body: { orderNumber } }, response);
    return [response.statusCode, result];
  }

  assert.equal((await submit('invalid'))[0], 400);
  assert.equal(calls.length, 0);
  const [missingStatus, missing] = await submit();
  assert.equal(missingStatus, 404);
  assert.match(missing.message, /تعذر إكمال الاستعلام/);
  assert.equal(calls.some(url => url.origin !== environment.SUPABASE_URL), false);
  assert.equal(failures, 1);

  rows = [{ id: 'registered', tracking_token: null }];
  const [pendingStatus, pending] = await submit();
  assert.equal(pendingStatus, 200);
  assert.match(pending.redirectTo, /^\/lt_/);
  assert.match(rows[0].tracking_token, /^[A-Za-z0-9_-]{32}$/);
  rows[0].tracking_token = 'registered-tracking-token';
  const [readyStatus, ready] = await submit();
  assert.equal(readyStatus, 200);
  assert.match(ready.trackingToken, /^lt_[A-Za-z0-9_-]+$/);
  assert.equal(ready.redirectTo, '/' + ready.trackingToken);
  assert.notEqual(ready.trackingToken, rows[0].tracking_token);
  assert.equal(ready.verificationRequired, true);

  databaseStatus = 502;
  assert.equal((await submit())[0], 503);
  assert.equal(failures, 1);

  databaseStatus = 200;
  for (const [handler, service, product] of [[chatgpt, 'chatgpt', 'ChatGPT Plus'], [crunchyroll, 'crunchyroll', 'Crunchyroll Mega Fan']]) {
    rows = [];
    const [missingCode, missingOrder] = await submit(undefined, handler);
    assert.equal(missingCode, 404);
    assert.match(missingOrder.message, /تعذر إكمال الاستعلام/);
    rows = [{ id: 'registered', tracking_token: null, service_type: service, product_name: product, payment_status: 'paid' }];
    rows[0].status = 'awaiting_restock';
    const [waitingCode, waitingOrder] = await submit(undefined, handler);
    if (service === 'crunchyroll') {
      assert.equal(waitingCode, 200);
      assert.match(waitingOrder.redirectTo, /^\/lt_/);
      rows[0].status = 'active';
    } else {
      assert.equal(waitingCode, 409);
      assert.equal(waitingOrder.code, 'ORDER_PREPARING');
      assert.match(waitingOrder.message, /قيد التجهيز/);
    }
    rows[0].tracking_token = 'registered-tracking-token';
    const [verifiedCode, matchingOrder] = await submit(undefined, handler);
    assert.equal(verifiedCode, 200);
    assert.match(matchingOrder.token, /^lt_[A-Za-z0-9_-]+$/);
    assert.notEqual(matchingOrder.token, rows[0].tracking_token);
    assert.equal(matchingOrder.redirectTo, '/' + matchingOrder.token);
  }
});
