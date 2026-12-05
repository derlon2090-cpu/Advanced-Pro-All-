import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import login from '../api/admin/login.js';
import session from '../api/admin/session.js';
import operations from '../api/admin/operations.js';
import { setSession } from '../lib/admin-auth.js';
import { generateTotp } from '../lib/totp.js';

const migration = filename => readFile(new URL('../supabase/migrations/' + filename, import.meta.url), 'utf8');

test('configuration audit keeps the server actor and excludes account credentials', async context => {
  const db = new PGlite();
  context.after(() => db.close());
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create table stores (id uuid);
    create table email_accounts (id uuid, store_id uuid, is_active boolean, totp_secret text, crunchyroll_profiles jsonb);
    create table salla_product_mappings (id uuid);
    create table system_settings (singleton boolean);
    create table audit_logs (id bigint generated always as identity, store_id uuid,
      actor_type text, actor_id text, action text, entity_type text, entity_id uuid,
      metadata jsonb, created_at timestamptz);
  `);
  await db.exec(await migration('20261205090000_immutable_audit_and_privileges.sql'));
  await db.exec(await migration('20261205110000_audit_actor_and_safe_snapshots.sql'));
  await db.exec(`
    set role service_role;
    set request.headers = '{"x-advpro-audit-actor":"owner%40example.com"}';
    insert into email_accounts values ('00000000-0000-4000-8000-000000000001', null, true, 'test-secret', '[{"pin":"9876"}]');
    update email_accounts set is_active = false;
    reset role;
  `);
  const { rows:[event] } = await db.query('select actor_type, actor_id, metadata from audit_logs order by id desc limit 1');
  assert.equal(event.actor_type, 'admin');
  assert.equal(event.actor_id, 'owner%40example.com');
  assert.equal(event.metadata.old.is_active, true);
  assert.equal(event.metadata.new.is_active, false);
  assert.doesNotMatch(JSON.stringify(event.metadata), /totp_secret|crunchyroll_profiles|test-secret|9876/);
  await db.exec('set role service_role');
  await assert.rejects(db.exec('delete from audit_logs'), { code:'42501' });
});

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

test('sessions for support cannot change account settings or access profile PINs', async context => {
  const env = {
    ADMIN_EMAILS:'owner@example.com,support@example.com',
    ADMIN_SESSION_SECRET:'test-admin-secret',
    DEVICE_BINDING_SECRET:'test-device-secret',
    SUPABASE_URL:'https://database.example',
    SUPABASE_SERVICE_ROLE_KEY:'test-service',
  };
  for (const [key,value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    context.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  context.mock.method(globalThis, 'fetch', async input => {
    const path = new URL(input).pathname;
    if (path.endsWith('/check_admin_owner_device')) return Response.json('trusted');
    if (path.endsWith('/check_admin_login_block')) return Response.json(false);
    assert.fail('Support request reached a protected database operation');
  });
  const loginResponse = responseStub();
  setSession(loginResponse, { email:'support@example.com', deviceHash:'a'.repeat(64) });
  const headers = { host:'waleed.advpro.app', 'x-forwarded-for':'192.0.2.1',
    cookie:loginResponse.getHeader('Set-Cookie').split(';')[0] };
  for (const request of [
    { method:'POST', body:{ action:'save_settings' } },
    { method:'GET', query:{ _route:'profile-pins' } },
  ]) {
    const response = responseStub();
    await operations({ ...request, headers }, response);
    assert.equal(response.statusCode, 403);
  }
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
    if (url.pathname.endsWith('/check_admin_owner_device')) return Response.json('unclaimed');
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
  const second = await submit();
  assert.equal(second.statusCode, 401);
  assert.equal(second.body.attemptsRemaining, 1);
  const third = await submit();
  assert.equal(third.statusCode, 403);
  assert.equal(third.body.code, 'ADMIN_DEVICE_BANNED');

  const fourth = await submit();
  assert.equal(fourth.statusCode, 403);
  assert.equal(fourth.body.code, 'ADMIN_DEVICE_BANNED');
  assert.equal(authCalls, 3);
  const changedAddress = await submit({ headers: { ...headers, 'x-vercel-forwarded-for': '203.0.113.10' } });
  const changedBrowser = await submit({ headers: { ...headers, cookie: '' } });
  assert.equal(changedAddress.statusCode, 403);
  assert.equal(changedBrowser.statusCode, 403);
  assert.equal(authCalls, 3);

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
  setSession(signedSession, { email: 'owner@example.com', deviceHash: 'a'.repeat(64) });
  const adminHeaders = { ...cleanHeaders, cookie: signedSession.headers.get('set-cookie').split(';')[0] };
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
