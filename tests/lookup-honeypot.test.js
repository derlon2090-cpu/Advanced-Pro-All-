import test from 'node:test';
import assert from 'node:assert/strict';
import { requireLookupHoneypot } from '../lib/lookup-honeypot.js';
import { readFile } from 'node:fs/promises';
import { servePortalPage } from '../lib/portal-page.js';

const reply = () => ({ statusCode:200, headers:{}, setHeader(k,v){this.headers[k]=v;return this}, status(v){this.statusCode=v;return this}, json(v){this.body=v;return this} });

test('ordinary lookup passes without a challenge and honeypot receives 429', async () => {
  const normal = reply();
  assert.equal(await requireLookupHoneypot({ headers:{host:'advpro.app'}, body:{} }, normal), true);
  assert.equal(normal.statusCode, 200);
  const trapped = reply();
  assert.equal(await requireLookupHoneypot({ headers:{host:'anime.advpro.app'}, body:{website:'bot'} }, trapped), false);
  assert.equal(trapped.statusCode, 429);
  assert.equal(trapped.headers['Retry-After'], '60');
});

test('silent client keeps an inaccessible honeypot and loads no Google challenge', async () => {
  const client = await readFile(new URL('../lib/honeypot-client.js',import.meta.url),'utf8');
  assert.match(client,/aria-hidden="true"/);
  assert.match(client,/tabindex="-1"/);
  assert.match(client,/autocomplete="off"/);
  assert.doesNotMatch(client,/google\.com|grecaptcha|execute\(/);
});

test('customer lookup uses the WAF-covered canonical path without bypass rewrites', async () => {
  const config=JSON.parse(await readFile(new URL('../vercel.json',import.meta.url),'utf8'));
  const source=await readFile(new URL('../ui/single-order-home.html',import.meta.url),'utf8');
  const warranty=await readFile(new URL('../ui/compensate-portal.html',import.meta.url),'utf8');
  assert.match(source,/fetch\('\/api\/public\/lookup'/);
  assert.match(warranty,/api\('\/api\/public\/lookup'/);
  assert.ok(!config.rewrites.some(route=>['/api/public/orders/lookup','/api/public/warranty/lookup'].includes(route.source)));
});

test('unknown portal paths return a real no-store 404 before loading settings', async () => {
  const response={statusCode:200,headers:{},setHeader(key,value){this.headers[key]=value;return this},status(code){this.statusCode=code;return this},send(body){this.body=body;return this}};
  await servePortalPage({url:'/not-found/check-123',headers:{host:'advpro.app'}},response,'home');
  assert.equal(response.statusCode,404);
  assert.match(response.headers['Cache-Control'],/no-store/);
  assert.equal(response.headers['Referrer-Policy'],'no-referrer');
  assert.match(response.body,/404/);
});
