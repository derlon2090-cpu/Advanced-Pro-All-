import test from 'node:test';
import assert from 'node:assert/strict';
import { explainPortalIssue, enrichPortalIssue, runOperationalRecovery } from '../lib/resilience-engine.js';

test('playbooks never echo raw errors or personal details', () => {
  const result = explainPortalIssue('DEVICE_MISMATCH', { orderNumber: '12345', email: 'private@example.com', stack: 'secret stack', password: 'secret' });
  assert.equal(result.code, 'DEVICE_MISMATCH');
  assert.doesNotMatch(JSON.stringify(result), /private@example.com|secret stack|password/);
  assert.equal(result.nextAction.type, 'support');
});

test('AI failure returns the deterministic explanation', async () => {
  const previous = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'test-key';
  try {
    const result = await enrichPortalIssue('UPSTREAM_TIMEOUT', {}, { fetcher: async () => { throw new Error('raw server stack'); } });
    assert.deepEqual(result, explainPortalIssue('UPSTREAM_TIMEOUT'));
  } finally {
    if (previous === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previous;
  }
});

test('security restrictions cannot be recovered automatically', async () => {
  for (const type of ['device_mismatch', 'frozen_violation']) {
    assert.deepEqual(await runOperationalRecovery({ type }), { recovered: false, blocked: true });
  }
});

test('paid Salla order is recovered through reference lookup and ingested once', async () => {
  const oldToken = process.env.SALLA_ACCESS_TOKEN, oldSecret = process.env.SALLA_WEBHOOK_SECRET;
  process.env.SALLA_ACCESS_TOKEN = 'test-token';
  process.env.SALLA_WEBHOOK_SECRET = 'test-secret';
  const urls = [], ingested = [];
  const fetcher = async url => {
    urls.push(url);
    return { ok: true, status: 200, json: async () => urls.length === 1
      ? { data: [{ id: 77, reference_id: '12345' }] }
      : { data: { id: 77, reference_id: '12345', payment_status: 'paid', items:[{ id:88, name:'service' }] } } };
  };
  try {
    assert.deepEqual(await runOperationalRecovery({ type: 'salla_order_lookup', orderNumber: '12345', fetcher, ingest: async order => { ingested.push(order.id); return true; } }), { recovered: true });
    assert.match(urls[0], /reference_id=12345/);
    assert.deepEqual(ingested, [77]);
  } finally {
    if (oldToken === undefined) delete process.env.SALLA_ACCESS_TOKEN; else process.env.SALLA_ACCESS_TOKEN = oldToken;
    if (oldSecret === undefined) delete process.env.SALLA_WEBHOOK_SECRET; else process.env.SALLA_WEBHOOK_SECRET = oldSecret;
  }
});

test('Salla order ID and light details recover through direct lookup and item fetch', async () => {
  const oldSecret = process.env.SALLA_WEBHOOK_SECRET;
  process.env.SALLA_WEBHOOK_SECRET = 'test-secret';
  const urls = [];
  const fetcher = async url => {
    urls.push(url);
    if (url.includes('reference_id=')) return { ok:true, status:200, json:async () => ({ data:[] }) };
    if (url.includes('/orders/items?')) return { ok:true, status:200, json:async () => ({ data:[{ id:88, name:'service' }] }) };
    return { ok:true, status:200, json:async () => ({ data:{ id:77, reference_id:'12345', payment_status:{ slug:'paid' } } }) };
  };
  try {
    const recovered = await runOperationalRecovery({ type:'salla_order_lookup', orderNumber:'77', fetcher,
      tokenProvider:async () => 'test-token', ingest:async order => order.items.length === 1 });
    assert.deepEqual(recovered, { recovered:true, canonicalNumber:'12345' });
    assert.ok(urls.some(url => url.endsWith('/orders/77')));
    assert.ok(urls.some(url => url.includes('/orders/items?order_id=77')));
  } finally {
    if (oldSecret === undefined) delete process.env.SALLA_WEBHOOK_SECRET;
    else process.env.SALLA_WEBHOOK_SECRET = oldSecret;
  }
});

test('Salla connection failure is not reported as a nonexistent order', async () => {
  const oldSecret = process.env.SALLA_WEBHOOK_SECRET;
  process.env.SALLA_WEBHOOK_SECRET = 'test-secret';
  try {
    const result = await runOperationalRecovery({ type:'salla_order_lookup', orderNumber:'12345',
      tokenProvider:async () => 'test-token', fetcher:async () => { throw new Error('upstream timeout'); } });
    assert.deepEqual(result, { recovered:false, reason:'unavailable' });
  } finally {
    if (oldSecret === undefined) delete process.env.SALLA_WEBHOOK_SECRET;
    else process.env.SALLA_WEBHOOK_SECRET = oldSecret;
  }
});
