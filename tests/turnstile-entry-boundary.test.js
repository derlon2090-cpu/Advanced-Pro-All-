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
});

test('portal backends require Turnstile only at the first entry boundary', async () => {
  const [track, chatgpt, crunchyroll, lookup] = await Promise.all([
    source('../api/public/track.js'),
    source('../api/public/chatgpt.js'),
    source('../api/public/crunchyroll.js'),
    source('../api/public/lookup.js'),
  ]);

  assert.doesNotMatch(track, /requireTurnstile/);
  assert.equal((chatgpt.match(/requireTurnstile\(request, response\)/g) || []).length, 1);
  assert.equal((crunchyroll.match(/requireTurnstile\(request, response\)/g) || []).length, 1);
  assert.match(lookup, /isFirstHubLogin/);
  assert.doesNotMatch(lookup, /\['claim-referral','rate-order','redeem-points'\]\.includes\([^\n]+requireTurnstile/);
});
