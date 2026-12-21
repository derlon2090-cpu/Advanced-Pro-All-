import test from 'node:test';
import assert from 'node:assert/strict';
import { safeEqualSecret } from '../lib/timing-safe.js';
import cronHandler from '../api/cron.js';
import emailWebhook from '../api/webhooks/email.js';

function mockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; return this; },
    json(b) { this.body = b; return this; },
  };
  return res;
}

test('safeEqualSecret handles constant-time equality, UTF-8, and non-strings safely', () => {
  assert.equal(safeEqualSecret('secret-123', 'secret-123'), true);
  assert.equal(safeEqualSecret('secret-124', 'secret-123'), false);
  assert.equal(safeEqualSecret('short', 'much-longer-secret'), false);
  assert.equal(safeEqualSecret('مفتاح-عربي', '0123456789'), false);
  assert.equal(safeEqualSecret(undefined, 'secret'), false);
  assert.equal(safeEqualSecret(['secret'], 'secret'), false);
  assert.equal(safeEqualSecret('secret', ''), false);
  assert.equal(safeEqualSecret('', ''), false);
});

test('cron salla-token-refresh fails closed with 401 on missing or wrong secret', async () => {
  const prev = process.env.CRON_SECRET;
  try {
    process.env.CRON_SECRET = 'test-cron-secret-value';
    const r1 = mockRes();
    await cronHandler({ query: { job: 'salla-token-refresh' }, headers: {} }, r1);
    assert.equal(r1.statusCode, 401);

    const r2 = mockRes();
    await cronHandler({ query: { job: 'salla-token-refresh' }, headers: { authorization: 'Bearer wrong' } }, r2);
    assert.equal(r2.statusCode, 401);
  } finally {
    if (prev === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prev;
  }
});

test('email webhook fails closed with 401 on both worker and inbound paths', async () => {
  const prev = process.env.INBOUND_EMAIL_WEBHOOK_SECRET;
  try {
    process.env.INBOUND_EMAIL_WEBHOOK_SECRET = 'test-email-secret';
    const r1 = mockRes();
    await emailWebhook({ method: 'POST', headers: { 'x-worker-secret': ['bad'] }, body: { kind: 'otp' } }, r1);
    assert.equal(r1.statusCode, 401);

    const r2 = mockRes();
    await emailWebhook({ method: 'POST', headers: { authorization: 'Bearer wrong', 'x-inbound-secret': 'wrong' }, body: {} }, r2);
    assert.equal(r2.statusCode, 401);
  } finally {
    if (prev === undefined) delete process.env.INBOUND_EMAIL_WEBHOOK_SECRET;
    else process.env.INBOUND_EMAIL_WEBHOOK_SECRET = prev;
  }
});
