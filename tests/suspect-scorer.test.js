import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeAccountSuspects } from '../lib/security/suspect-scorer.js';

const accountId = 'account-1';
const activeOrders = [
  { id: 'old', accountId, order_number: '33', active: true, security_strikes: 0, locked_device_fingerprint_hash: 'device-old' },
  { id: 'new', accountId, order_number: '34', active: true, security_strikes: 0, locked_device_fingerprint_hash: 'device-new' },
];

test('ranks correlated recent activity above a stable inactive older customer', () => {
  const incidentTime = '2026-12-05T12:00:00.000Z';
  const result = analyzeAccountSuspects(accountId, {
    orders: activeOrders,
    incidentTime,
    portalActivity: [
      { order_id: 'old', activity_type: 'account_details_viewed', occurred_at: '2026-12-01T12:00:00.000Z' },
      { order_id: 'new', activity_type: 'account_details_viewed', occurred_at: '2026-12-05T11:56:00.000Z' },
    ],
    mailEvents: [
      { suspected_order_id: 'new', event_type: 'web_login', received_at: '2026-12-05T12:00:00.000Z' },
    ],
  });

  assert.equal(result[0].orderId, 'new');
  assert.equal(result[0].score, 75);
  assert.equal(result[0].reviewRequired, true);
  assert.ok(result[0].reasons.some(reason => reason.code === 'correlated_provider_alert'));
  assert.equal(result[1].score, 0);
  assert.ok(result[1].reasons.some(reason => reason.code === 'stable_device_no_recent_portal_activity'));
});

test('does not rank orders belonging to a different account or released seats', () => {
  const result = analyzeAccountSuspects(accountId, {
    incidentTime: '2026-12-05T12:00:00.000Z',
    orders: [...activeOrders, { id: 'other', accountId: 'account-2', order_number: '35', active: true }],
  });
  assert.deepEqual(result.map(item => item.orderId), ['old', 'new']);
  assert.equal(result.every(item => item.score === 0), true);
});
