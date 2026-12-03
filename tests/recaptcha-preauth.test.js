import test from 'node:test';
import assert from 'node:assert/strict';
import { handleRecaptchaPreauth, requireRecaptchaOrPreauth, validRecaptchaPreauth } from '../lib/recaptcha-preauth.js';

const response = () => ({ statusCode: 200, headers: {}, setHeader(k,v){this.headers[k]=v;return this}, status(v){this.statusCode=v;return this}, json(v){this.body=v;return this} });

test('reCAPTCHA pre-auth issues one cross-subdomain secure cookie', async t => {
  const previous = { recaptcha: process.env.RECAPTCHA_SECRET_KEY, binding: process.env.DEVICE_BINDING_SECRET, url:process.env.SUPABASE_URL, key:process.env.SUPABASE_SERVICE_ROLE_KEY };
  t.after(() => { process.env.RECAPTCHA_SECRET_KEY=previous.recaptcha; process.env.DEVICE_BINDING_SECRET=previous.binding; process.env.SUPABASE_URL=previous.url; process.env.SUPABASE_SERVICE_ROLE_KEY=previous.key; });
  process.env.RECAPTCHA_SECRET_KEY = 'test-secret'; process.env.DEVICE_BINDING_SECRET = 'binding-secret'; process.env.SUPABASE_URL='https://db.example'; process.env.SUPABASE_SERVICE_ROLE_KEY='test-key';
  const originalFetch = global.fetch;
  t.after(() => { global.fetch = originalFetch; });
  let claims=0;
  global.fetch = async url => String(url).includes('recaptcha/api/siteverify')
    ? Response.json({ success:true, hostname:'advpro.app' })
    : Response.json(claims++ ? [] : [{token_hash:'claimed'}]);
  const issued=response();
  await handleRecaptchaPreauth({ method:'POST', headers:{host:'advpro.app'}, body:{recaptchaToken:'verified'} }, issued);
  assert.equal(issued.statusCode,200);
  assert.match(issued.headers['Set-Cookie'],/^advpro_public_preauth=/);
  assert.match(issued.headers['Set-Cookie'],/Domain=\.advpro\.app/);
  assert.match(issued.headers['Set-Cookie'],/HttpOnly; Secure; SameSite=Lax/);
  const cookie=issued.headers['Set-Cookie'].split(';')[0];
  assert.equal(validRecaptchaPreauth({headers:{host:'anime.advpro.app',cookie}}),true);
  assert.equal(validRecaptchaPreauth({headers:{host:'waleed.advpro.app',cookie}}),false);
  const replay=response();
  await handleRecaptchaPreauth({ method:'POST', headers:{host:'advpro.app'}, body:{recaptchaToken:'verified'} }, replay);
  assert.equal(replay.statusCode,403);
  assert.equal(replay.body.code,'RECAPTCHA_REPLAYED');
  const accepted=response();
  assert.equal(await requireRecaptchaOrPreauth({headers:{host:'anime.advpro.app',cookie},body:{}},accepted),true);
});
