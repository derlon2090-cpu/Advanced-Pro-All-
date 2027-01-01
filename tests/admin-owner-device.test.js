import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import login from '../api/admin/login.js';
import operations from '../api/admin/operations.js';
import session from '../api/admin/session.js';
import { generateTotp } from '../lib/totp.js';

function responseStub() {
  const headers = new Map();
  return {
    statusCode: 0, headers,
    status(code) { this.statusCode = code; return this; },
    setHeader(key, value) { headers.set(key.toLowerCase(), value); return this; },
    getHeader(key) { return headers.get(key.toLowerCase()); },
    json(body) { this.body = body; return this; },
    send(body) { this.body = body; return this; },
  };
}

const cookieParts = response => [].concat(response.headers.get('set-cookie') || []).map(value => value.split(';')[0]);
const requestHeaders = (userAgent, cookie = '') => ({
  host: 'waleed.advpro.app', origin: 'https://waleed.advpro.app',
  'x-vercel-forwarded-for': '203.0.113.44', 'x-vercel-ip-country': 'SA',
  'user-agent': userAgent, cookie,
});

test('owner Windows device receives one-year trust and signs in again without an enrollment code', async context => {
  const values = {
    SUPABASE_URL: 'https://database.example', SUPABASE_ANON_KEY: 'test-anon',
    SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-secret',
    DEVICE_BINDING_SECRET: 'test-device-binding-secret-that-is-long-enough',
    ADMIN_SESSION_SECRET: 'test-session-secret-that-is-long-enough',
    ADMIN_OWNER_BOOTSTRAP_KEY: 'test-bootstrap-key-that-is-long-enough',
    ADMIN_EMAILS: 'owner@example.com', ADMIN_MFA_TOTP_SECRET: 'JBSWY3DPEHPK3PXP', VERCEL_ENV: 'production',
  };
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    context.after(() => previous === undefined ? delete process.env[key] : process.env[key] = previous);
    process.env[key] = value;
  }

  let owner = null, denied = 0, userLookups = 0, orderVersion = 1;
  let seatChecks=[],archived=null;
  context.mock.method(globalThis, 'fetch', async (input, options = {}) => {
    const url = new URL(input);
    const body = options.body ? JSON.parse(options.body) : {};
    if (url.pathname === '/auth/v1/token') return Response.json({ access_token: 'unused', user: { email: 'owner@example.com' } });
    if (url.pathname === '/auth/v1/user') { userLookups++; return Response.json({ email: 'owner@example.com' }); }
    if(url.pathname.endsWith('/account_assignments')) return Response.json(seatChecks.shift()?[{id:'seat'}]:[]);
    if(url.pathname.endsWith('/email_accounts')){
      if(options.method==='PATCH'){
        archived=body.archived_at;
        assert.equal(body.is_active,!archived);
        return Response.json([{id:'account'}]);
      }
      return Response.json([{crunchyroll_profiles:[],is_active:true,archived_at:null,archive_reason:null}]);
    }
    if(url.pathname.endsWith('/admin_watch_state')){
      assert.deepEqual(body,{p_alerts:'21-4'});
      return Response.json({revision:'35-8',alerts:'21-4',mail:'0',topic:'a'.repeat(64)});
    }
    if (url.pathname.endsWith('/orders')) {
      assert.equal(url.searchParams.get('limit'),'1');
      assert.equal(url.searchParams.get('select'),'id,updated_at');
      return Response.json([{id:'private-order-id',updated_at:orderVersion}]);
    }
    if (['order_reviews','compensation_requests','admin_security_alerts','admin_notifications'].includes(url.pathname.split('/').at(-1))) return Response.json([]);
    if (url.pathname.endsWith('/admin_trusted_devices')) return Response.json(owner ? [{ platform_hash: owner.platform }] : []);
    if (url.pathname.endsWith('/check_admin_owner_device')) {
      if (!owner) return Response.json(body.p_is_windows && body.p_device_hash ? 'unclaimed' : 'denied');
      return Response.json(body.p_is_windows && body.p_device_hash === owner.device && body.p_platform_hash === owner.platform ? 'trusted' : 'denied');
    }
    if (url.pathname.endsWith('/claim_admin_owner_device')) {
      if (!owner || body.p_force) owner = { device: body.p_device_hash, platform: body.p_platform_hash };
      return Response.json(owner.device === body.p_device_hash && owner.platform === body.p_platform_hash);
    }
    if (url.pathname.endsWith('/check_admin_login_block')) {
      assert.deepEqual(Object.keys(body).sort(), ['p_device_hash', 'p_ip']);
      return Response.json(false);
    }
    if (url.pathname.endsWith('/record_admin_login')) {
      assert.deepEqual(Object.keys(body).sort(), ['p_browser', 'p_country', 'p_device', 'p_device_hash', 'p_failed', 'p_ip', 'p_user_agent']);
      return Response.json([{ banned: false, attempts_remaining: 3 }]);
    }
    if (url.pathname.endsWith('/record_admin_owner_denial')) { denied++; return new Response(null, { status: 204 }); }
    assert.fail('Unexpected upstream request: ' + url.pathname);
  });

  const windows = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0';
  const unregistered = responseStub();
  await login({method:'POST',headers:requestHeaders(windows),body:{
    email:'owner@example.com',password:'correct',
  }},unregistered);
  assert.equal(unregistered.statusCode,428);
  assert.equal(unregistered.body.code,'ADMIN_DEVICE_VERIFICATION_REQUIRED');
  const first = responseStub();
  await login({ method: 'POST', headers: requestHeaders(windows), body: { email: 'owner@example.com', password: 'correct', mfaCode: generateTotp('JBSWY3DPEHPK3PXP').code } }, first);
  assert.equal(first.statusCode, 200);
  const issued = [].concat(first.headers.get('set-cookie'));
  assert.ok(issued.some(value => /^admin_trusted_device=/.test(value) && /Max-Age=31536000/.test(value) && /HttpOnly/.test(value) && /Secure/.test(value) && /SameSite=Lax/.test(value)));
  assert.ok(issued.some(value => /^__Host-admin_session=/.test(value) && /Max-Age=31536000/.test(value) && /HttpOnly/.test(value) && /Secure/.test(value) && /SameSite=Lax/.test(value)));

  const cookies = cookieParts(first).join('; ');
  const refreshed = responseStub();
  await session({ method: 'GET', headers: requestHeaders(windows, cookies), query: {} }, refreshed);
  assert.equal(refreshed.statusCode, 200);
  assert.equal(refreshed.body.email, 'owner@example.com');
  assert.equal(userLookups, 0, 'F5 validation must not depend on Supabase Auth or server memory');

  const dashboard = responseStub();
  await session({ method: 'GET', headers: requestHeaders(windows, cookies), query: { _route: 'admin-page' } }, dashboard);
  assert.equal(dashboard.statusCode, 200);
  assert.match(dashboard.body, /<main[^>]+data-admin-view="dashboard"/);
  assert.equal(dashboard.headers.get('cache-control'), 'private, no-store');

  const trustedOnly = cookieParts(first).find(value => value.startsWith('admin_trusted_device='));
  const pulse=responseStub();
  await operations({method:'GET',headers:requestHeaders(windows,cookies),query:{_route:'admin-pulse',alerts:'21-4'}},pulse);
  assert.equal(pulse.statusCode,200);
  assert.equal(pulse.headers.get('cache-control'),'private, no-store');
  assert.deepEqual(JSON.parse(JSON.stringify(pulse.body)),{revision:'35-8',alerts:'21-4',mail:'0'});
  const pulseDenied=responseStub();
  await operations({method:'GET',headers:requestHeaders(windows,trustedOnly),query:{_route:'admin-pulse'}},pulseDenied);
  assert.equal(pulseDenied.statusCode,401);
  async function pollDashboard(){
    const result=responseStub();
    await operations({method:'GET',headers:requestHeaders(windows,cookies),query:{_route:'security-alerts',watch:'orders'}},result);
    assert.equal(result.statusCode,200);
    assert.match(result.body.revision,/^[a-f0-9]{64}$/);
    assert.doesNotMatch(JSON.stringify(result.body),/private-order-id/);
    return result.body.revision;
  }
  const before=await pollDashboard();
  assert.equal(await pollDashboard(),before);
  orderVersion++;
  assert.notEqual(await pollDashboard(),before);
  const profileQuery = { _route:'profile-pins', accountId:'00000000-0000-4000-8000-000000000001' };
  const profiles = responseStub();
  await operations({method:'GET', headers:requestHeaders(windows,cookies), query:profileQuery},profiles);
  assert.equal(profiles.statusCode,200);
  assert.deepEqual(profiles.body,{profiles:[]});
  assert.equal(profiles.getHeader('cache-control'),'private, no-store');
  async function archive(checks){
    seatChecks=checks;
    const result=responseStub();
    await operations({method:'POST',headers:requestHeaders(windows,cookies),query:{},
      body:{action:'archive_email_account',emailAccountId:profileQuery.accountId}},result);
    return result.statusCode;
  }
  assert.equal(await archive([true]),409);
  assert.equal(archived,null);
  assert.equal(await archive([false,true]),409);
  assert.equal(archived,null);
  assert.equal(await archive([false,false]),200);
  assert.ok(Date.parse(archived));
  const unauthorized = responseStub();
  await operations({method:'GET', headers:requestHeaders(windows,trustedOnly), query:profileQuery},unauthorized);
  assert.equal(unauthorized.statusCode,401);
  const crossSite = responseStub();
  await operations({method:'POST', headers:{...requestHeaders(windows,cookies),origin:'https://example.com'}, query:{}, body:{action:'save_mapping'}},crossSite);
  assert.equal(crossSite.statusCode,403);
  const signedOut = responseStub();
  await session({method:'POST',headers:requestHeaders(windows,cookies),query:{_route:'logout'}},signedOut);
  assert.equal(signedOut.statusCode,200);
  assert.match(String(signedOut.headers.get('set-cookie')),/__Host-admin_session=;.*Max-Age=0/);
  const trustedLogin = responseStub();
  await login({method:'POST',headers:requestHeaders(windows,trustedOnly),body:{
    email:'owner@example.com',password:'correct',
  }},trustedLogin);
  assert.equal(trustedLogin.statusCode,200);
  assert.ok([].concat(trustedLogin.headers.get('set-cookie')).some(value=>value.startsWith('__Host-admin_session=')));
  const direct = responseStub();
  await session({ method: 'GET', headers: requestHeaders(windows, trustedOnly), query: { _route: 'admin-page' } }, direct);
  assert.equal(direct.statusCode, 200);
  assert.match(direct.body, /id="dashboard"/);
  assert.match(direct.body, /<main[^>]+data-admin-view="login"/);
  assert.ok(![].concat(direct.headers.get('set-cookie') || []).some(value => /^__Host-admin_session=/.test(value)));
  const trustedOnlyApi = responseStub();
  await session({ method: 'GET', headers: requestHeaders(windows, trustedOnly), query: {} }, trustedOnlyApi);
  assert.equal(trustedOnlyApi.statusCode, 401);

  const sessionOnly = cookieParts(first).find(value => value.startsWith('__Host-admin_session='));
  const recovered = responseStub();
  await session({ method: 'GET', headers: requestHeaders(windows, sessionOnly), query: { _route: 'admin-page' } }, recovered);
  assert.equal(recovered.statusCode, 200);
  assert.match(recovered.body, /<main[^>]+data-admin-view="login"/);
  const recoveryCookies = [].concat(recovered.headers.get('set-cookie'));
  assert.ok(recoveryCookies.some(value => /^admin_trusted_device=/.test(value)));
  assert.ok(!recoveryCookies.some(value => /^__Host-admin_session=/.test(value)));
  const originalSession = responseStub();
  await session({ method:'GET', headers:requestHeaders(windows, cookies), query:{} }, originalSession);
  assert.equal(originalSession.statusCode, 200);

  const recoveryEntry = responseStub();
  await session({ method: 'GET', headers: requestHeaders(windows), query: { _route: 'admin-page' } }, recoveryEntry);
  assert.equal(recoveryEntry.statusCode, 200);
  assert.match(recoveryEntry.body, /دخول المشرفين/);
  const recoveryBrowser = cookieParts(recoveryEntry).find(value => value.startsWith('admin_trusted_device='));
  const reclaimed = responseStub();
  await login({ method: 'POST', headers: requestHeaders(windows, recoveryBrowser), body: { email: 'owner@example.com', password: 'correct', mfaCode: generateTotp('JBSWY3DPEHPK3PXP').code } }, reclaimed);
  assert.equal(reclaimed.statusCode, 200);
  assert.ok([].concat(reclaimed.headers.get('set-cookie')).some(value => /^__Host-admin_session=/.test(value)));
  const replacedDevice = responseStub();
  await session({ method:'GET', headers:requestHeaders(windows, recoveryBrowser + '; ' + sessionOnly), query:{} }, replacedDevice);
  assert.equal(replacedDevice.statusCode, 401);

  const iphone = responseStub();
  await session({ method: 'GET', headers: requestHeaders('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) Safari/605.1'), query: { _route: 'admin-page' } }, iphone);
  assert.equal(iphone.statusCode, 404);
  assert.match(iphone.body, /404: NOT_FOUND/);

  const otherWindows = responseStub();
  await session({ method: 'GET', headers: requestHeaders('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Firefox/132.0'), query: { _route: 'admin-page' } }, otherWindows);
  assert.equal(otherWindows.statusCode, 404);
  assert.match(otherWindows.body, /404: NOT_FOUND/);
  assert.equal(denied, 2);
});

test('generated admin page displays the server-selected view without a session overlay', async () => {
  const html = await readFile(new URL('../dist/admin.html', import.meta.url), 'utf8');
  assert.match(html, /#admin\[data-admin-view="?dashboard"?\]\s*#login\s*\{\s*display:\s*none\s*;?\s*\}/);
  assert.match(html, /#admin\[data-admin-view="?dashboard"?\]\s*#dashboard\s*\{\s*display:\s*block\s*;?\s*\}/);
  assert.doesNotMatch(html, /جارِ التحقق من الجلسة/);
  const scripts = await Promise.all([...html.matchAll(/src="(\/assets\/inline-[a-f0-9]+\.js)"/g)]
    .map(([, path]) => readFile(new URL('../public' + path, import.meta.url), 'utf8')));
  assert.ok(scripts.some(script => script.includes('/api/admin/login')));
  assert.ok(scripts.every(script => !script.includes('/api/admin/session')));
  const auth = await readFile(new URL('../lib/admin-auth.js', import.meta.url), 'utf8');
  assert.match(auth, /365 \* 24 \* 60 \* 60/);
  const sessionRoute = await readFile(new URL('../api/admin/session.js', import.meta.url), 'utf8');
  assert.doesNotMatch(sessionRoute, /auth\/v1\/user/);
});

test('owner-device migration claims exactly one device and rejects a replacement', async context => {
  const db = new PGlite();
  context.after(() => db.close());
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create table public.audit_logs (
      id bigint generated always as identity primary key, actor_type text not null,
      action text not null, entity_type text not null, metadata jsonb not null default '{}',
      created_at timestamptz not null default now()
    );
    create table public.admin_notifications (
      id bigint generated always as identity primary key, dedupe_key text not null unique,
      category text not null default 'system', severity text not null default 'info',
      title text not null, message text not null, source text not null default 'system',
      action_tab text, is_read boolean not null default false, read_at timestamptz,
      created_at timestamptz not null default now(), updated_at timestamptz not null default now()
    );
  `);
  const sql = await readFile(new URL('../supabase/migrations/20261129000400_admin_owner_device_lock.sql', import.meta.url), 'utf8');
  await db.exec(sql);
  const first = 'a'.repeat(64), second = 'b'.repeat(64), platform = 'c'.repeat(64);
  assert.equal((await db.query('select public.check_admin_owner_device($1,$2,true) state', [first, platform])).rows[0].state, 'unclaimed');
  assert.equal((await db.query('select public.claim_admin_owner_device($1,$2,false) claimed', [first, platform])).rows[0].claimed, true);
  assert.equal((await db.query('select public.check_admin_owner_device($1,$2,true) state', [first, platform])).rows[0].state, 'trusted');
  assert.equal((await db.query('select public.check_admin_owner_device($1,$2,true) state', [second, platform])).rows[0].state, 'denied');
  assert.equal((await db.query('select public.claim_admin_owner_device($1,$2,false) claimed', [second, platform])).rows[0].claimed, false);
  assert.equal((await db.query('select public.claim_admin_owner_device($1,$2,true) claimed', [second, platform])).rows[0].claimed, true);
});
