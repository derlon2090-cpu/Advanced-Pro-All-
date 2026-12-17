import test from 'node:test';
import assert from 'node:assert/strict';
import { requireRecaptchaOrPreauth } from '../lib/recaptcha-preauth.js';
import { readFile } from 'node:fs/promises';

const reply = () => ({ statusCode:200, headers:{}, setHeader(k,v){this.headers[k]=v;return this}, status(v){this.statusCode=v;return this}, json(v){this.body=v;return this} });

test('ordinary lookup passes without a challenge and honeypot receives 429', async () => {
  const normal = reply();
  assert.equal(await requireRecaptchaOrPreauth({ headers:{host:'advpro.app'}, body:{} }, normal), true);
  assert.equal(normal.statusCode, 200);
  const trapped = reply();
  assert.equal(await requireRecaptchaOrPreauth({ headers:{host:'anime.advpro.app'}, body:{website:'bot'} }, trapped), false);
  assert.equal(trapped.statusCode, 429);
  assert.equal(trapped.headers['Retry-After'], '60');
});

test('silent client keeps an inaccessible honeypot and loads no Google challenge', async () => {
  const client = await readFile(new URL('../lib/recaptcha-client.js',import.meta.url),'utf8');
  assert.match(client,/aria-hidden="true"/);
  assert.match(client,/tabindex="-1"/);
  assert.match(client,/autocomplete="off"/);
  assert.doesNotMatch(client,/google\.com|grecaptcha|execute\(/);
});
