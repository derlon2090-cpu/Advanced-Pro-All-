import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { detectInAppBrowser, isInAppBrowser, chromeIntentUrl } from '../lib/in-app-browser.js';
import { disallowedMutationOrigin } from '../lib/request-origin.js';
import { handler as sallaWebhook } from '../api/webhooks/salla.js';
import track from '../api/public/track.js';
import { createHmac } from 'node:crypto';

test('in-app browsers are identified before device verification and Chrome intent stays on approved hosts', async () => {
  for (const agent of ['WhatsApp', 'Telegram', 'TikTok', 'BytedanceWebview', 'Musical_ly', 'Instagram', 'Snapchat', 'FBAN', 'FBAV', 'Twitter', 'Line/1.0']) {
    assert.ok(detectInAppBrowser(agent), agent);
    assert.equal(isInAppBrowser(agent), true);
  }
  assert.equal(isInAppBrowser('Mozilla/5.0 Chrome/120 Safari/537'), false);
  assert.match(chromeIntentUrl('https://anime.advpro.app/?order=123'), /order=123/);
  assert.equal(chromeIntentUrl('https://evil.example/?order=123'), null);
  const source = await readFile(new URL('../lib/order-progress.js', import.meta.url), 'utf8');
  assert.match(source, /if \(embedded\) return false;[\s\S]*?collectDeviceDna\(\)/);
});

test('transfer lock persists after three failures on the same order', async t => {
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.exec(`
    create role anon; create role authenticated; create role service_role;
    create table orders (
      id uuid primary key, store_id uuid, order_number text, tracking_token text,
      status text, payment_status text, expires_at timestamptz, cooldown_until timestamptz,
      locked_device_fingerprint_hash text, customer_device_resets_used integer default 0,
      device_bind_token_hash text, customer_phone text, free_resets_remaining integer,
      locked_device_name text, device_physical_signals jsonb, trusted_browser_hashes jsonb,
      locked_browser_fingerprint_hash text, locked_browser_family text, locked_os_name text,
      registered_city_hash text, registered_city_name text, registered_country_code text,
      device_last_seen_at timestamptz, device_transfer_locked_until timestamptz,
      active_login_window_until timestamptz, updated_at timestamptz
    );
    create table admin_notifications (dedupe_key text primary key, category text, severity text, title text, message text, source text, action_tab text, is_read boolean);
    create table service_reauth_sessions (order_id uuid, closed_at timestamptz);
    create table device_access_events (order_id uuid, physical_core_hash text, browser_dna_hash text, device_name text, city_hash text, city_name text, country_code text, decision text, confidence numeric);
    create table audit_logs (store_id uuid, actor_type text, action text, entity_type text, entity_id uuid, metadata jsonb);
  `);
  await pg.exec(await readFile(new URL('../supabase/migrations/20261216040000_persistent_transfer_lockout.sql', import.meta.url), 'utf8'));
  const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  await pg.query(`insert into orders(id,order_number,tracking_token,status,payment_status,expires_at,locked_device_fingerprint_hash,device_bind_token_hash,customer_phone)
    values($1,'80','token','delivered','paid',now() + interval '1 day','old','binding','0501234567')`, [id]);
  const attempt = async digits => (await pg.query('select customer_reset_order_device($1,$2,$3,$4,$5) as result', [id, 'token', digits, 'binding', {}])).rows[0].result;
  assert.equal(await attempt('0000'), 'DEVICE_RESET_OWNERSHIP');
  assert.equal(await attempt('0000'), 'DEVICE_RESET_OWNERSHIP');
  assert.equal(await attempt('0000'), 'DEVICE_RESET_LOCKED_NEW');
  assert.equal(await attempt('4567'), 'DEVICE_RESET_LOCKED');
  const { rows: [order] } = await pg.query('select transfer_failed_attempts, transfer_locked_until from orders where id=$1', [id]);
  assert.equal(order.transfer_failed_attempts, 3);
  assert.ok(order.transfer_locked_until);
  assert.equal((await pg.query('select count(*)::int as count from admin_notifications')).rows[0].count, 1);
});

test('vault and webhook routes enforce isolated reveal and replay receipts', async () => {
  const [track, webhook, vercel, client] = await Promise.all([
    readFile(new URL('../api/public/track.js', import.meta.url), 'utf8'),
    readFile(new URL('../api/webhooks/salla.js', import.meta.url), 'utf8'),
    readFile(new URL('../vercel.json', import.meta.url), 'utf8'),
    readFile(new URL('../lib/credential-reveal-client.js', import.meta.url), 'utf8'),
  ]);
  assert.match(track, /const accountEmail = null, accountPassword = null, profileName = null, profilePin = null/);
  assert.match(track, /request\.query\?\._route === 'vault-reveal'/);
  assert.match(client, /\/api\/public\/track\?_route=vault-reveal/);
  assert.match(webhook, /claim\.status === 409\) return json\(response, 200/);
  const headers = JSON.parse(vercel).headers[0].headers;
  assert.match(headers.find(item => item.key === 'Cache-Control').value, /no-store/);
  assert.equal(headers.find(item => item.key === 'Referrer-Policy').value, 'no-referrer');
});

test('vault reveal allows only POST and never caches error responses', async () => {
  const response = { status(code) { this.code = code; return this; }, setHeader(name,value) { this.headers ||= {}; this.headers[name]=value; return this; }, json(body) { this.body = body; return this; } };
  await track({ method:'GET', query:{ _route:'vault-reveal' }, headers:{ host:'advpro.app' } }, response);
  assert.equal(response.code, 405);
  assert.equal(response.body.code, 'METHOD_NOT_ALLOWED');
  assert.match(response.headers['Cache-Control'],/no-store/);
});

test('Vercel Hobby stays within twelve functions with vault and logout actions in existing handlers', async () => {
  const groups = ['admin', 'public', 'vault', 'webhooks'];
  const counts = await Promise.all(groups.map(async group =>
    (await readdir(new URL(`../api/${group}/`, import.meta.url)).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    })).filter(name => name.endsWith('.js')).length));
  assert.ok(counts.reduce((total, count) => total + count, 1) <= 12); // api/cron.js
  const config = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url), 'utf8'));
  assert.ok(config.rewrites.some(route => route.source === '/api/admin/logout' && route.destination === '/api/admin/session?_route=logout'));
  const session = await readFile(new URL('../api/admin/session.js', import.meta.url), 'utf8');
  assert.match(session, /isCrossOriginAdminRequest\(request\)/);
  assert.match(session, /clearSession\(response\)/);
});

test('foreign Origin is rejected and a replayed signed Salla event has no second effect', async t => {
  assert.equal(disallowedMutationOrigin({ method:'POST', headers:{ host:'advpro.app', origin:'https://evil.example' } }), true);
  assert.equal(disallowedMutationOrigin({ method:'POST', headers:{ host:'anime.advpro.app', origin:'https://anime.advpro.app' } }), false);
  const previousVercel = process.env.VERCEL_ENV;
  process.env.VERCEL_ENV = 'production';
  assert.equal(disallowedMutationOrigin({ method:'POST', headers:{ host:'advpro.app' } }), true);
  previousVercel === undefined ? delete process.env.VERCEL_ENV : process.env.VERCEL_ENV = previousVercel;
  const previous = Object.fromEntries(['SALLA_WEBHOOK_SECRET','SUPABASE_URL','SUPABASE_SERVICE_ROLE_KEY'].map(key => [key, process.env[key]]));
  process.env.SALLA_WEBHOOK_SECRET = 'test-secret';
  process.env.SUPABASE_URL = 'https://example.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-key';
  t.after(() => { for (const [key, value] of Object.entries(previous)) value === undefined ? delete process.env[key] : process.env[key] = value; });
  let claims = 0;
  t.mock.method(globalThis, 'fetch', async input => {
    if (String(input).includes('/processed_webhook_events')) { claims++; return new Response('', { status:409 }); }
    assert.fail('A replayed event performed an additional operation');
  });
  const raw = Buffer.from(JSON.stringify({ event:'order.payment.updated', event_id:'event-1', merchant:123, data:{ id:42, number:'42' } }));
  const request = { method:'POST', query:{}, headers:{ 'x-salla-signature':createHmac('sha256','test-secret').update(raw).digest('hex') }, body:raw };
  const response = () => ({ status(code) { this.code=code; return this; }, json(body) { this.body=body; return this; } });
  for (let i=0; i<2; i++) {
    const result = response();
    await sallaWebhook(request, result);
    assert.equal(result.code, 200);
    assert.equal(result.body.duplicate, true);
  }
  assert.equal(claims, 2);
});
