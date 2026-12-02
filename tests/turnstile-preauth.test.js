import test from 'node:test';
import assert from 'node:assert/strict';
import { handleTurnstilePreauth, requireTurnstileOrPreauth, validTurnstilePreauth } from '../lib/turnstile-preauth.js';

const responseStub = () => ({
  statusCode: 200,
  headers: {},
  body: null,
  setHeader(name, value) { this.headers[name] = value; },
  status(code) { this.statusCode = code; return this; },
  json(value) { this.body = value; return this; }
});

const request = ({ headers = {}, body = {}, ...extra } = {}) => ({
  method: 'POST',
  headers: { host: 'advpro.app', 'x-forwarded-for': '203.0.113.10', ...headers },
  body: { turnstileToken: 'verified-token', ...body },
  ...extra,
});

const restoreEnv = (name, value) => value === undefined ? delete process.env[name] : process.env[name] = value;

test('pre-auth issues a host-bound secure cookie only after a real Turnstile success', async t => {
  const previous = {
    secret: process.env.DEVICE_BINDING_SECRET,
    turnstile: process.env.TURNSTILE_SECRET_KEY,
    vercel: process.env.VERCEL_ENV,
    fetch: globalThis.fetch,
  };
  t.after(() => {
    restoreEnv('DEVICE_BINDING_SECRET', previous.secret);
    restoreEnv('TURNSTILE_SECRET_KEY', previous.turnstile);
    restoreEnv('VERCEL_ENV', previous.vercel);
    globalThis.fetch = previous.fetch;
  });
  process.env.DEVICE_BINDING_SECRET = 'device-binding-secret-for-tests';
  process.env.TURNSTILE_SECRET_KEY = 'turnstile-secret-for-tests';
  process.env.VERCEL_ENV = 'production';
  globalThis.fetch = async () => new Response(JSON.stringify({ success: true, hostname: 'advpro.app' }), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  });

  const issued = responseStub();
  await handleTurnstilePreauth(request(), issued);
  assert.equal(issued.statusCode, 200);
  assert.equal(issued.body.ok, true);
  assert.match(issued.headers['Set-Cookie'], /^advpro_preauth=/);
  assert.match(issued.headers['Set-Cookie'], /Max-Age=900; HttpOnly; Secure; SameSite=Lax/);

  const cookie = issued.headers['Set-Cookie'].split(';')[0];
  const authorizedRequest = request({ headers: { cookie } });
  assert.equal(validTurnstilePreauth(authorizedRequest), true);
  assert.equal(await requireTurnstileOrPreauth(authorizedRequest, responseStub()), true);
  assert.equal(validTurnstilePreauth(request({ headers: { host: 'anime.advpro.app', cookie } })), false);
});

test('pre-auth never converts a fail-open Turnstile outage into a trusted cookie', async t => {
  const previous = {
    secret: process.env.DEVICE_BINDING_SECRET,
    turnstile: process.env.TURNSTILE_SECRET_KEY,
    vercel: process.env.VERCEL_ENV,
    fetch: globalThis.fetch,
  };
  t.after(() => {
    restoreEnv('DEVICE_BINDING_SECRET', previous.secret);
    restoreEnv('TURNSTILE_SECRET_KEY', previous.turnstile);
    restoreEnv('VERCEL_ENV', previous.vercel);
    globalThis.fetch = previous.fetch;
  });
  process.env.DEVICE_BINDING_SECRET = 'device-binding-secret-for-tests';
  process.env.TURNSTILE_SECRET_KEY = 'turnstile-secret-for-tests';
  process.env.VERCEL_ENV = 'production';
  globalThis.fetch = async () => { throw new Error('network unavailable'); };

  const response = responseStub();
  await handleTurnstilePreauth(request(), response);
  assert.equal(response.statusCode, 503);
  assert.equal(response.headers['Set-Cookie'], undefined);
});
