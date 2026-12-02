import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = path => readFile(new URL(path, import.meta.url), 'utf8');

test('Turnstile client protects entry requests without intercepting authenticated portal actions', async () => {
  const client = await source('../lib/turnstile-client.js');
  assert.match(client, /api\/public\/orders\/lookup/);
  assert.match(client, /api\/public\/warranty\/lookup/);
  assert.match(client, /chatgpt\|crunchyroll/);
  assert.match(client, /api\/public\/customer\/hub/);
  assert.doesNotMatch(client, /api\/public\/verify-device/);
  assert.doesNotMatch(client, /api\/public\/track\/\(\?:\[\^\/\]\+\)/);
  assert.doesNotMatch(client, /TOKEN_REFRESH_MS|تعذر تجديد التحقق الأمني تلقائيًا/);
  assert.match(client, /turnstile-status[^]*Cloudflare — جارٍ تجهيز التحقق الآمن/);
  assert.match(client, /start\(\);[^]*if \(!window\.turnstile\)/);
  assert.match(client, /const RECOVERY_MS = 5000/);
  assert.match(client, /record\.status\.textContent = 'إعادة محاولة التحقق ↻'/);
  assert.match(client, /script\.onerror = \(\) => records\.forEach\(showRetry\)/);
  assert.match(client, /\/api\/public\/pre-auth/);
  assert.match(client, /PREAUTHORIZED/);
  assert.match(client, /advanced-pro-turnstile-ready/);
});

test('portal build starts the official Turnstile script before the shared client', async () => {
  const build = await source('../scripts/build.mjs');
  const api = build.indexOf('challenges.cloudflare.com/turnstile/v0/api.js?render=explicit');
  const client = build.indexOf('/lib/turnstile-client.js');
  assert.ok(api !== -1 && client !== -1 && api < client);
  assert.match(build, /fetchpriority="high"/);
  assert.match(build, /onload=onAdvancedProTurnstileLoad/);
});

test('portal backends require Turnstile only at the first entry boundary', async () => {
  const [track, chatgpt, crunchyroll, lookup] = await Promise.all([
    source('../api/public/track.js'),
    source('../api/public/chatgpt.js'),
    source('../api/public/crunchyroll.js'),
    source('../api/public/lookup.js'),
  ]);

  assert.doesNotMatch(track, /requireTurnstile/);
  assert.equal((chatgpt.match(/requireTurnstileOrPreauth\(request, response\)/g) || []).length, 1);
  assert.equal((crunchyroll.match(/requireTurnstileOrPreauth\(request, response\)/g) || []).length, 1);
  assert.match(lookup, /isFirstHubLogin/);
  assert.match(lookup, /handleTurnstilePreauth/);
  assert.doesNotMatch(lookup, /\['claim-referral','rate-order','redeem-points'\]\.includes\([^\n]+requireTurnstile/);
});
