import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import login from '../api/admin/login.js';
import session from '../api/admin/session.js';
import operations from '../api/admin/operations.js';
import { setSession } from '../lib/admin-auth.js';
import { decryptPassword } from '../lib/account-credentials.js';
import { trustedAdminBrowser } from './helpers/admin-browser.js';
import { generateTotp } from '../lib/totp.js';

const migration = filename => readFile(new URL('../supabase/migrations/' + filename, import.meta.url), 'utf8');

function responseStub() {
  const headers = new Map();
  return {
    statusCode: 0,
    headers,
    status(code) { this.statusCode = code; return this; },
    setHeader(key, value) { headers.set(key.toLowerCase(), value); return this; },
    getHeader(key) { return headers.get(key.toLowerCase()); },
    json(body) { this.body = body; return this; },
    send(body) { this.body = body; return this; },
  };
}

test('manual Crunchyroll orders encrypt legacy inventory and retry the rolled-back assignment', async context => {
  const settings = {
    SUPABASE_URL: 'https://database.example', SUPABASE_SERVICE_ROLE_KEY: 'test-service',
    ADMIN_EMAILS: 'owner@example.com', ADMIN_SESSION_SECRET: 'isolated-session-key',
    DEVICE_BINDING_SECRET: 'isolated-device-key', CREDENTIALS_ENCRYPTION_KEY: 'isolated-credential-key',
    VERCEL_ENV: 'production',
  };
  for (const [key, value] of Object.entries(settings)) {
    const previous = process.env[key];
    process.env[key] = value;
    context.after(() => previous === undefined ? delete process.env[key] : process.env[key] = previous);
  }
  const trusted = trustedAdminBrowser();
  const signed = responseStub();
  setSession(signed, { email: 'owner@example.com', deviceHash: trusted.deviceHash });
  const headers = {
    host: 'waleed.advpro.app', origin:'https://waleed.advpro.app', 'x-vercel-forwarded-for': '203.0.113.9',
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0',
    cookie: trusted.cookie + '; ' + signed.headers.get('set-cookie').split(';')[0],
  };
  const legacy = [1,2,3,4].map(n => ({ name: String(n), pin: String(n).repeat(4) }));
  let stored = legacy;
  const transactions = [];
  context.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    const path = url.pathname.replace('/rest/v1/', '');
    if (path === 'rpc/check_admin_owner_device') return Response.json('trusted');
    if (path === 'rpc/check_admin_login_block') return Response.json(false);
    if (path === 'stores') return Response.json([{ id: 'fixture-store' }]);
    if (path === 'orders') return Response.json([]);
    if (path === 'customers') return Response.json([{ id: 'fixture-customer' }]);
    if (path === 'rpc/loyalty_create_manual_order') {
      transactions.push(options.body);
      if (stored === legacy) return Response.json({
        code: '23514', message: 'violates check constraint "email_accounts_crunchyroll_pins_encrypted"',
      }, { status: 400 });
      return Response.json({ code: 'OK', id: 'fixture-order', assigned: true });
    }
    assert.equal(path, 'email_accounts');
    assert.equal(url.searchParams.get('store_id'), 'eq.fixture-store');
    assert.equal(url.searchParams.get('account_mode'), 'eq.shared');
    assert.match(url.searchParams.get('or'), /pin\.match\./);
    if (options.method === 'PATCH') {
      assert.equal(url.searchParams.get('id'), 'eq.fixture-account');
      stored = JSON.parse(options.body).crunchyroll_profiles;
      return new Response(null, { status: 204 });
    }
    return Response.json([{ id: 'fixture-account', crunchyroll_profiles: stored }]);
  });
  const reply = responseStub();
  await operations({
    method: 'POST', headers, body: {
      action: 'create_manual_order',
      manualOrder: { order_number: '12345', product_name: 'Fixture', service_type: 'crunchyroll' },
    },
  }, reply);
  assert.equal(reply.statusCode, 201);
  assert.equal(reply.body.assigned, true);
  assert.equal(transactions.length, 2);
  assert.equal(transactions[0], transactions[1]);
  assert.deepEqual(stored.map(({ name, pin }) => ({ name, pin: decryptPassword(pin) })), legacy);
});

test('three failed admin logins persist one permanent ban, alert and audit event', async context => {
  const db = new PGlite();
  context.after(() => db.close());
  await db.exec('create role anon; create role authenticated; create role service_role bypassrls;');
  await db.exec([
    'create table public.audit_logs (id bigint generated always as identity primary key,',
    'actor_type text not null, actor_id text, action text not null, entity_type text not null,',
    "entity_id uuid, metadata jsonb not null default '{}', created_at timestamptz not null default now());",
  ].join(' '));
  await db.exec(await migration('031_admin_notification_bell.sql'));
  await db.exec(await migration('033_admin_permanent_ban.sql'));
  const acl = await db.query([
    "select has_function_privilege('anon', 'public.record_admin_login(inet,text,boolean,text,text,text,text)', 'execute') as anonymous_exec,",
    "has_table_privilege('authenticated', 'public.admin_security_alerts', 'select') as authenticated_read",
  ].join(' '));
  assert.deepEqual(acl.rows[0], { anonymous_exec: false, authenticated_read: false });

  for (const [key, value] of Object.entries({
    SUPABASE_URL: 'https://database.example',
    SUPABASE_ANON_KEY: 'test-anon',
    SUPABASE_SERVICE_ROLE_KEY: 'test-service',
    ADMIN_EMAILS: 'owner@example.com',
    ADMIN_SESSION_SECRET: 'test-session-secret-that-is-long-enough',
    DEVICE_BINDING_SECRET: 'test-device-binding-secret-that-is-long-enough',
    RECAPTCHA_SECRET_KEY: 'test-recaptcha-secret',
    ADMIN_MFA_TOTP_SECRET: 'JBSWY3DPEHPK3PXP',
    VERCEL_ENV: 'production',
  })) {
    const previous = process.env[key];
    context.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }

  const trusted = trustedAdminBrowser();
  let authCalls = 0;
  context.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    if (url.hostname === 'www.google.com' && url.pathname === '/recaptcha/api/siteverify') return Response.json({ success: true, hostname: 'waleed.advpro.app' });
    const body = options?.body ? JSON.parse(options.body) : {};
    assert.equal(url.origin, 'https://database.example');
    if (url.pathname === '/auth/v1/token') {
      authCalls++;
      return Response.json({ error_code: 'invalid_credentials' }, { status: 400 });
    }
    if (url.pathname.endsWith('/check_admin_owner_device')) return Response.json(body.p_device_hash === trusted.deviceHash ? 'trusted' : 'unclaimed');
    if (url.pathname.endsWith('/check_admin_login_block')) {
      const { rows } = await db.query('select public.check_admin_login_block($1, $2) as banned', [body.p_ip, body.p_device_hash]);
      return Response.json(rows[0].banned);
    }
    if (url.pathname.endsWith('/record_admin_login')) {
      const { rows } = await db.query('select * from public.record_admin_login($1,$2,$3,$4,$5,$6,$7)', [
        body.p_ip, body.p_device_hash, body.p_failed, body.p_user_agent, body.p_country, body.p_device, body.p_browser,
      ]);
      return Response.json(rows);
    }
    if (url.pathname.endsWith('/unban_admin_login')) {
      const { rows } = await db.query('select public.unban_admin_login($1,$2) as lifted', [body.p_ban_id, body.p_actor]);
      return Response.json(rows[0].lifted);
    }
    if (url.pathname.endsWith('/admin_security_alerts')) {
      const { rows } = await db.query('select id from public.admin_security_alerts where not is_read');
      return Response.json(rows.slice(0, 1), { headers: { 'content-range': rows.length ? '0-0/' + rows.length : '*/0' } });
    }
    if (url.pathname.endsWith('/admin_notifications')) {
      const { rows } = await db.query("select * from public.admin_notifications where source = 'admin_security'");
      return Response.json(rows);
    }
    if (url.pathname.endsWith('/read_admin_security_alerts')) {
      await db.query('select public.read_admin_security_alerts()');
      return new Response(null, { status: 204 });
    }
    assert.fail('Unexpected upstream request');
  });

  const headers = {
    host: 'waleed.advpro.app',
    origin: 'https://waleed.advpro.app',
    'x-vercel-forwarded-for': '203.0.113.9',
    'x-vercel-ip-country': 'SA',
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0',
  };
  const credentials = { email: 'owner@example.com', password: 'incorrect', recaptchaToken: 'test-token', mfaCode: generateTotp('JBSWY3DPEHPK3PXP').code };
  async function submit(overrides = {}) {
    const response = responseStub();
    await login({ method: 'POST', headers, body: credentials, ...overrides }, response);
    return response;
  }

  const first = await submit();
  assert.equal(first.statusCode, 401);
  assert.equal(first.body.attemptsRemaining, 2);
  const browserCookie = first.headers.get('set-cookie').split(';')[0];
  headers.cookie = browserCookie;
  const second = await submit({ body:{ ...credentials, mfaCode:'invalid' } });
  assert.equal(second.statusCode, 401);
  assert.equal(second.body.code, 'ADMIN_MFA_INVALID');
  assert.equal(second.body.attemptsRemaining, 1);
  const third = await submit();
  assert.equal(third.statusCode, 403);
  assert.equal(third.body.code, 'ADMIN_DEVICE_BANNED');

  const fourth = await submit();
  assert.equal(fourth.statusCode, 403);
  assert.equal(fourth.body.code, 'ADMIN_DEVICE_BANNED');
  assert.equal(authCalls, 2);
  const changedAddress = await submit({ headers: { ...headers, 'x-vercel-forwarded-for': '203.0.113.10' } });
  const changedBrowser = await submit({ headers: { ...headers, cookie: '' } });
  assert.equal(changedAddress.statusCode, 403);
  assert.equal(changedBrowser.statusCode, 403);
  assert.equal(authCalls, 2);

  const blocks = await db.query('select * from public.admin_security_blocks');
  assert.equal(blocks.rows.length, 2);
  assert.ok(blocks.rows.every(row => row.is_permanently_banned && row.failed_attempts === 3));
  const alerts = await db.query('select * from public.admin_security_alerts');
  assert.equal(alerts.rows.length, 1);
  assert.equal(alerts.rows[0].details.country, 'SA');
  assert.equal(alerts.rows[0].details.browser, 'Chrome');
  assert.equal((await db.query('select * from public.audit_logs')).rows[0].action, 'admin_login_permanent_ban');

  const page = responseStub();
  await session({ method: 'GET', headers, query: { _route: 'admin-page' } }, page);
  assert.equal(page.statusCode, 403);
  assert.match(page.body, /قفل أمني/);
  const adminApi = responseStub();
  await operations({ method: 'GET', headers }, adminApi);
  assert.equal(adminApi.statusCode, 403);

  const cleanHeaders = { ...headers, cookie: '', 'x-vercel-forwarded-for': '203.0.113.99' };
  const signedSession = responseStub();
  setSession(signedSession, { email:'owner@example.com', deviceHash:trusted.deviceHash });
  const adminHeaders = { ...cleanHeaders, cookie: trusted.cookie + '; ' + signedSession.headers.get('set-cookie').split(';')[0] };
  const bell = responseStub();
  await operations({ method: 'GET', headers: adminHeaders, query: { _route: 'security-alerts' } }, bell);
  assert.equal(bell.statusCode, 200);
  assert.equal(bell.body.unread, 1);
  assert.equal(bell.body.notifications.length, 1);
  assert.equal(bell.body.notifications[0].severity, 'critical');
  assert.match(bell.body.notifications[0].message, /Windows.*Chrome.*SA.*203\.0\.113\.9.*UTC/);
  const read = responseStub();
  await operations({ method: 'POST', headers: adminHeaders, body: { action: 'mark_admin_security_alerts_read' } }, read);
  assert.equal(read.statusCode, 200);
  assert.equal((await db.query('select is_read from public.admin_security_alerts')).rows[0].is_read, true);
  assert.ok((await db.query('select read_at from public.admin_notifications')).rows[0].read_at);

  const unban = { method: 'POST', headers: cleanHeaders, body: { action: 'unban_admin_login', banId: alerts.rows[0].id } };
  const anonymous = responseStub();
  await operations(unban, anonymous);
  assert.equal(anonymous.statusCode, 401);
  const authenticated = responseStub();
  await operations({ ...unban, headers: adminHeaders }, authenticated);
  assert.equal(authenticated.statusCode, 200);
  assert.equal((await submit()).body.attemptsRemaining, 2);
});
