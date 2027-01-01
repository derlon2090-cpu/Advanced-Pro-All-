import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { handleOrderSessionLogs, maskSessionIp, requestSessionDetails } from '../lib/session-log-api.js';
import { isConfirmedCrunchyrollLogin, recordConfirmedCrunchyrollLogin } from '../api/webhooks/email.js';

test('Crunchyroll session history follows the OTP card', async () => {
  const page = await readFile(new URL('../ui/crunchyroll-portal.html', import.meta.url), 'utf8');
  const start = page.indexOf('<section class="otp-step"');
  const row=page.indexOf('<div class="details-secondary">', start);
  const end=page.indexOf('<details class="glass-note warranty-note"', row);
  assert.ok(row>start);
  assert.ok(start > 0 && end > start);
  assert.match(page.slice(row, end), /<section id="sessionActivity"[^>]*><\/section>/);
});

test('Crunchyroll warranty history retains violations and security log without generating a seat switch link',async()=>{
  const page=await readFile(new URL('../ui/crunchyroll-portal.html',import.meta.url),'utf8');
  const card=page.match(/<details class="glass-note warranty-note">[\s\S]*?<\/details>/)?.[0]||'';
  assert.match(card,/سجل الضمان والتعويض النشط/);
  assert.match(card,/id="showViolations"/);
  assert.match(card,/href="#securityLog" id="securityLogLink"/);
  assert.doesNotMatch(page,/helpLink|التبديل الذاتي لمقاعد الضمان|warranty\.advpro\.app/);
});

test('only an explicit post-approval provider notice confirms Crunchyroll login', () => {
  assert.equal(isConfirmedCrunchyrollLogin('New Login to Your Account', 'A new login was completed.'), true);
  assert.equal(isConfirmedCrunchyrollLogin('Verify your new login', 'Approve this request'), false);
  assert.equal(isConfirmedCrunchyrollLogin('Login verification code', '123456'), false);
  assert.equal(isConfirmedCrunchyrollLogin('New Login to Your Account', 'If this was not you, contact support'), true);
  assert.equal(isConfirmedCrunchyrollLogin('New device sign-in failed', ''), false);
});

test('login confirmation is tied to exactly one opened approval session and deduplicated by provider message', async () => {
  const sessions=[{ order_id:'order-1', approval_clicked_at:new Date().toISOString(), orders:{store_id:'store-1',bound_stream_device_name:'Samsung TV'} }];
  const audit=[], query=async (path, options={})=>{
    if(path.startsWith('service_reauth_sessions?'))return Response.json(sessions);
    if(path.startsWith('audit_logs?'))return Response.json(audit);
    if(path==='audit_logs'&&options.method==='POST'){audit.push(JSON.parse(options.body));return Response.json({});}
    throw new Error(path);
  };
  const input={ messageId:'provider-42', accountId:'account-1', subject:'New Login to Your Account', query };
  assert.equal(await recordConfirmedCrunchyrollLogin(input),true);
  assert.equal(audit.length,1);
  assert.equal(audit[0].action,'crunchyroll_login_confirmed_by_mail');
  assert.equal(audit[0].metadata.device_label,'Samsung TV');
  assert.equal(await recordConfirmedCrunchyrollLogin(input),true);
  assert.equal(audit.length,1);
  sessions.push({order_id:'order-2',approval_clicked_at:new Date().toISOString(),orders:{}});
  assert.equal(await recordConfirmedCrunchyrollLogin({...input,messageId:'provider-43'}),false);
  assert.equal(audit.length,1);
});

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

test('OTP session history distinguishes device match from login and omits private evidence', async () => {
  const db = async path => {
    if (!path.startsWith('audit_logs?') || path.includes('customer_session_event_flagged')) return Response.json([]);
    const actions = new URLSearchParams(path.split('?')[1]).get('action');
    assert.ok(actions.includes('login_confirmed,') && actions.includes('approved,'));
    return Response.json(['approved','login_confirmed'].map((action,id)=>({
      id, action, created_at: new Date(id*1000).toISOString(),
      metadata:{account_email:'private@example.test',sealed:'secret',message_id:'private-id'}
    })));
  };
  const response = {setHeader(){},status(code){assert.equal(code,200);return this},json(data){return data}};
  const {events}=await handleOrderSessionLogs({method:'GET'},response,db,{id:'order'});
  assert.deepEqual(events.map(event=>event.title),['تم وصول الكود وتأكيد الدخول','تم وصول كود الدخول ومطابقة الجهاز']);
  assert.doesNotMatch(JSON.stringify(events),/private|secret/);
});

test('request metadata comes from server headers and never exposes a full IP', () => {
  assert.equal(maskSessionIp('176.45.66.77'), '176.45.**.**');
  const details = requestSessionDetails({ headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/131.0',
    'x-vercel-ip-city': 'Riyadh', 'x-vercel-ip-country': 'SA', 'x-forwarded-for': '176.45.66.77' } });
  assert.equal(details.ip_masked, '176.45.**.**');
  assert.ok(!JSON.stringify(details).includes('176.45.66.77'));
});
