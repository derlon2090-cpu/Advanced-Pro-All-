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
      : { data: { id: 77, reference_id: '12345', payment_status: 'paid' } } };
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
