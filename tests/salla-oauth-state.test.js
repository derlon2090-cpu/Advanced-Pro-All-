import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import sallaWeb, { handler, acceptsSallaOrder } from '../api/webhooks/salla.js';
import { decryptSensitivePayload } from '../lib/account-credentials.js';

test('signed Salla authorization pins the merchant and stores only encrypted credentials', async t=>{
  for(const [key,value] of Object.entries({SALLA_MERCHANT_ID:'42',SALLA_WEBHOOK_SECRET:'test',SUPABASE_URL:'https://db.example',SUPABASE_SERVICE_ROLE_KEY:'key',CREDENTIALS_ENCRYPTION_KEY:'fixture-key'})){
    const before=process.env[key];process.env[key]=value;
    t.after(()=>before===undefined?delete process.env[key]:process.env[key]=before);
  }
  const writes=[];
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    assert.match(url,/salla_oauth_credentials/);
    writes.push(JSON.parse(options.body));
    return Response.json([]);
  });
  const submit=async merchant=>{
    const body=Buffer.from(JSON.stringify({event:'app.store.authorize',merchant,data:{
      access_token:'test-access',refresh_token:'test-refresh',expires:Math.floor(Date.now()/1000)+3600,
    }}));
    const reply=response();
    await handler({method:'POST',body,headers:{'x-salla-signature':createHmac('sha256','test').update(body).digest('hex')}},reply);
    return reply;
  };
  assert.equal((await submit(51)).statusCode,403);
  assert.deepEqual((await submit(42)).body,{accepted:true});
  assert.equal(writes.length,1);
  assert.doesNotMatch(JSON.stringify(writes),/test-access|test-refresh/);
  assert.equal(decryptSensitivePayload(writes[0].encrypted_tokens).refresh_token,'test-refresh');
});

test('webhook rejects missing and incorrect authentication without logging header values', async t=>{
  const previous=process.env.SALLA_WEBHOOK_SECRET;
  process.env.SALLA_WEBHOOK_SECRET='fixture-secret';
  t.after(()=>previous===undefined?delete process.env.SALLA_WEBHOOK_SECRET:process.env.SALLA_WEBHOOK_SECRET=previous);
  const logs=[];
  t.mock.method(console,'error',line=>logs.push(JSON.parse(line)));
  const submit=headers=>sallaWeb.fetch(new Request('https://example.org/api/webhooks/salla',{
    method:'POST',headers,body:JSON.stringify({event:'webhook.test'})
  }));
  for(const headers of [{},{'x-salla-token':'wrong-value'},{authorization:'Bearer wrong-value'},{'x-salla-signature':'wrong-value'}]){
    assert.equal((await submit(headers)).status,401);
  }
  assert.deepEqual(logs.map(x=>x.reason),['WEBHOOK_AUTH_HEADER_MISSING','WEBHOOK_TOKEN_MISMATCH','WEBHOOK_BEARER_UNEXPECTED','WEBHOOK_SIGNATURE_MISMATCH']);
  assert.doesNotMatch(JSON.stringify(logs),/wrong-value|fixture-secret/);
  for(const headers of [{'x-salla-token':'fixture-secret'},{authorization:'fixture-secret'}]){
    assert.equal((await submit(headers)).status,200);
  }
});

function response() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

test('paid Salla orders remain eligible while their order state progresses', () => {
  for (const state of ['under_review','in_progress','completed']) {
    assert.equal(acceptsSallaOrder(state,'paid'),true);
    assert.equal(acceptsSallaOrder(state,''),state === 'completed');
    assert.equal(acceptsSallaOrder(state,'pending'),false);
  }
});

test('Salla OAuth callback fails closed without a strong state secret', async () => {
  const previous = process.env.SALLA_OAUTH_STATE;
  try {
    for (const state of [undefined, 'short']) {
      if (state === undefined) delete process.env.SALLA_OAUTH_STATE;
      else process.env.SALLA_OAUTH_STATE = state;
      const result = response();
      await handler({ method:'GET', query:{ _route:'oauth-callback', code:'test-code' } }, result);
      assert.equal(result.statusCode, 503);
    }
    process.env.SALLA_OAUTH_STATE = 'a'.repeat(32);
    const result = response();
    await handler({ method:'GET', query:{ _route:'oauth-callback', code:'test-code', state:'wrong' } }, result);
    assert.equal(result.statusCode, 403);
  } finally {
    if (previous === undefined) delete process.env.SALLA_OAUTH_STATE;
    else process.env.SALLA_OAUTH_STATE = previous;
  }
});

test('Salla test webhooks verify the exact raw body before accepting without database writes', async () => {
  const previous = process.env.SALLA_WEBHOOK_SECRET;
  process.env.SALLA_WEBHOOK_SECRET = 'webhook-test-secret';
  const raw = '{\n  "event": "app.test", "data": {}\n}';
  const signature = createHmac('sha256', process.env.SALLA_WEBHOOK_SECRET).update(raw).digest('hex');
  const deliver = async (headers, body = raw) => {
    const request = Readable.from([Buffer.from(body)]);
    request.method = 'POST';
    request.headers = headers;
    const result = response();
    await handler(request, result);
    return result;
  };
  try {
    const signed = await deliver({ 'x-salla-signature': signature });
    assert.equal(signed.statusCode, 200);
    assert.deepEqual(signed.body, { accepted: true, test: true });
    assert.equal((await deliver({ 'x-salla-signature': signature }, JSON.stringify(JSON.parse(raw)))).statusCode, 401);
    assert.equal((await deliver({})).statusCode, 401);
    assert.equal((await deliver({ authorization: 'wrong-token' })).statusCode, 401);
    const token = await deliver({ authorization: 'webhook-test-secret' });
    assert.equal(token.statusCode, 200);
    assert.deepEqual(token.body, { accepted: true, test: true });
    const orderSample = await deliver({ authorization: 'webhook-test-secret' }, '{"event":"order.created","data":{"test":true,"id":"sample"}}');
    assert.equal(orderSample.statusCode, 200);
    assert.deepEqual(orderSample.body, { accepted: true, test: true });
    assert.equal((await deliver({ authorization: 'Bearer webhook-test-secret' })).statusCode, 401);
    const parsed = response();
    await handler({ method: 'POST', headers: { 'x-salla-signature': signature }, body: JSON.parse(raw) }, parsed);
    assert.equal(parsed.statusCode, 400);
    const webResponse = await sallaWeb.fetch(new Request('https://advpro.app/api/webhooks/salla', {
      method:'POST',headers:{'content-type':'application/json','x-salla-signature':signature},body:raw,
    }));
    assert.equal(webResponse.status,200);
    assert.deepEqual(await webResponse.json(),{accepted:true,test:true});
    const unsigned = await sallaWeb.fetch(new Request('https://advpro.app/api/webhooks/salla', {
      method:'POST',headers:{'content-type':'application/json'},body:raw,
    }));
    assert.equal(unsigned.status,401);
  } finally {
    if (previous === undefined) delete process.env.SALLA_WEBHOOK_SECRET;
    else process.env.SALLA_WEBHOOK_SECRET = previous;
  }
});
