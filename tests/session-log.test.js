import test from 'node:test';
import assert from 'node:assert/strict';
import { handleOrderSessionLogs, maskSessionIp, requestSessionDetails } from '../lib/session-log-api.js';

test('session log returns only real order events, masks IPs, sorts newest first and flags a visible event', async () => {
  const order = { id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' };
  const audit = [{ id: 81, action: 'crunchyroll_vault_consent', created_at: '2026-12-11T12:00:00Z',
    metadata: { device_label: 'Windows 11 • Chrome', ip_masked: '176.45.**.**' } }];
  const device = [{ id: 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff', decision: 'registered_strict_browser',
    occurred_at: '2026-12-11T11:00:00Z', device_name: 'Windows 11', city_name: 'الرياض',
    country_code: 'SA', ip_address: '203.0.113.45' }];
  const writes = [];
  const db = async (path, options = {}) => {
    if (options.method === 'POST') { writes.push([path, JSON.parse(options.body)]); return Response.json({}); }
    if (path.startsWith('device_access_events?')) return Response.json(device, { headers: { 'Content-Range': '0-0/1' } });
    if (path.includes('customer_session_event_flagged')) return Response.json([]);
    if (path.startsWith('audit_logs?')) return Response.json(audit, { headers: { 'Content-Range': '0-0/1' } });
    throw new Error(path);
  };
  const response = () => ({ statusCode: 200, headers: {}, setHeader(name, value) { this.headers[name] = value; return this; },
    status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });
  const listed = await handleOrderSessionLogs({ method: 'GET', query: {} }, response(), db, order);
  assert.equal(listed.statusCode, 200);
  assert.equal(listed.body.totalCount, 2);
  assert.equal(listed.body.events.length, 2);
  assert.equal(listed.body.events[0].type, 'vault_unlocked');
  assert.equal(listed.body.events[1].ipMasked, '203.0.**.**');
  assert.ok(!JSON.stringify(listed.body).includes('203.0.113.45'));
  const flagged = await handleOrderSessionLogs({ method: 'POST', query: { _route: 'session-log-flag' },
    body: { eventId: listed.body.events[0].id } }, response(), db, order);
  assert.equal(flagged.statusCode, 200);
  assert.equal(writes[0][1].action, 'customer_session_event_flagged');
  assert.equal(writes[1][0].startsWith('admin_notifications?'), true);
  assert.equal(writes[1][1].entity_id, order.id);
});

test('request metadata comes from server headers and never exposes a full IP', () => {
  assert.equal(maskSessionIp('176.45.66.77'), '176.45.**.**');
  const details = requestSessionDetails({ headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/131.0',
    'x-vercel-ip-city': 'Riyadh', 'x-vercel-ip-country': 'SA', 'x-forwarded-for': '176.45.66.77' } });
  assert.equal(details.ip_masked, '176.45.**.**');
  assert.ok(!JSON.stringify(details).includes('176.45.66.77'));
});
