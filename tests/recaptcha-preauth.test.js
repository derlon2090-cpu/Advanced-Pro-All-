import test from 'node:test';
import assert from 'node:assert/strict';
import { handleRecaptchaPreauth, requireRecaptchaOrPreauth, validRecaptchaPreauth } from '../lib/recaptcha-preauth.js';

const response = () => ({ statusCode: 200, headers: {}, setHeader(k,v){this.headers[k]=v;return this}, status(v){this.statusCode=v;return this}, json(v){this.body=v;return this} });

test('reCAPTCHA pre-auth issues one cross-subdomain secure cookie', async t => {
  const previous = { recaptcha: process.env.RECAPTCHA_SECRET_KEY, binding: process.env.DEVICE_BINDING_SECRET };
  t.after(() => { process.env.RECAPTCHA_SECRET_KEY=previous.recaptcha; process.env.DEVICE_BINDING_SECRET=previous.binding; });
  process.env.RECAPTCHA_SECRET_KEY = 'test-secret'; process.env.DEVICE_BINDING_SECRET = 'binding-secret';
  const originalFetch = global.fetch;
  t.after(() => { global.fetch = originalFetch; });
  global.fetch = async () => Response.json({ success:true, hostname:'advpro.app' });
  const issued=response();
  await handleRecaptchaPreauth({ method:'POST', headers:{host:'advpro.app'}, body:{recaptchaToken:'verified'} }, issued);
  assert.equal(issued.statusCode,200);
  assert.match(issued.headers['Set-Cookie'],/^advpro_public_preauth=/);
  assert.match(issued.headers['Set-Cookie'],/Domain=\.advpro\.app/);
  assert.match(issued.headers['Set-Cookie'],/HttpOnly; Secure; SameSite=Lax/);
  const cookie=issued.headers['Set-Cookie'].split(';')[0];
  assert.equal(validRecaptchaPreauth({headers:{host:'anime.advpro.app',cookie}}),true);
  assert.equal(validRecaptchaPreauth({headers:{host:'waleed.advpro.app',cookie}}),false);
});

test('public entry validates a fresh reCAPTCHA token when keys are configured', async t => {
  const priorSecret = process.env.RECAPTCHA_SECRET_KEY;
  const priorSite = process.env.NEXT_PUBLIC_RECAPTCHA_SITE_KEY;
  const originalFetch = global.fetch;
  t.after(() => {
    if (priorSecret === undefined) delete process.env.RECAPTCHA_SECRET_KEY;
    else process.env.RECAPTCHA_SECRET_KEY = priorSecret;
    if (priorSite === undefined) delete process.env.NEXT_PUBLIC_RECAPTCHA_SITE_KEY;
    else process.env.NEXT_PUBLIC_RECAPTCHA_SITE_KEY = priorSite;
    global.fetch = originalFetch;
  });
  process.env.RECAPTCHA_SECRET_KEY = 'test-secret';
  process.env.NEXT_PUBLIC_RECAPTCHA_SITE_KEY = 'test-site';
  global.fetch = async () => Response.json({ success: true, hostname: 'advpro.app' });
  const request = { method: 'POST', headers: { host: 'advpro.app' }, body: { recaptchaToken: 'fresh' } };
  assert.equal(await requireRecaptchaOrPreauth(request, response()), true);
  const rejected = response();
  assert.equal(await requireRecaptchaOrPreauth({ ...request, body: {} }, rejected), false);
  assert.equal(rejected.statusCode, 403);
  assert.equal(rejected.body.code, 'RECAPTCHA_REQUIRED');
});

test('public entry keeps rate-limited lookup available while keys are missing', async t => {
  const priorSecret = process.env.RECAPTCHA_SECRET_KEY;
  const priorSite = process.env.NEXT_PUBLIC_RECAPTCHA_SITE_KEY;
  t.after(() => {
    if (priorSecret === undefined) delete process.env.RECAPTCHA_SECRET_KEY;
    else process.env.RECAPTCHA_SECRET_KEY = priorSecret;
    if (priorSite === undefined) delete process.env.NEXT_PUBLIC_RECAPTCHA_SITE_KEY;
    else process.env.NEXT_PUBLIC_RECAPTCHA_SITE_KEY = priorSite;
  });
  delete process.env.RECAPTCHA_SECRET_KEY;
  delete process.env.NEXT_PUBLIC_RECAPTCHA_SITE_KEY;
  const request = { method: 'POST', headers: { host: 'advpro.app' }, body: {} };
  assert.equal(await requireRecaptchaOrPreauth(request, response()), true);
  const rejected = response();
  assert.equal(await requireRecaptchaOrPreauth({ ...request, body: { website: 'bot' } }, rejected), false);
  assert.equal(rejected.statusCode, 400);
});
