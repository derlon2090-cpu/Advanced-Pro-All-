import test from 'node:test';
import assert from 'node:assert/strict';
import lookup from '../api/public/lookup.js';
import crunchyroll from '../api/public/crunchyroll.js';
import chatgpt from '../api/public/chatgpt.js';
import { lookupClientIp } from '../lib/lookup-failure-guard.js';

test('lookup accepts forwarded IPv4 lists and IPv6 without requiring device secret', async t => {
  const values={SUPABASE_URL:'https://database.example',SUPABASE_SERVICE_ROLE_KEY:'test-key'};
  for (const [key,value] of Object.entries(values)) {
    const before=process.env[key]; process.env[key]=value;
    t.after(()=>before===undefined?delete process.env[key]:process.env[key]=before);
  }
  const previous=process.env.DEVICE_BINDING_SECRET;
  delete process.env.DEVICE_BINDING_SECRET;
  t.after(()=>previous===undefined?delete process.env.DEVICE_BINDING_SECRET:process.env.DEVICE_BINDING_SECRET=previous);
  assert.equal(lookupClientIp({headers:{'x-forwarded-for':'2001:db8::1, 192.0.2.3'}}),'2001:db8::1');
  assert.equal(lookupClientIp({headers:{'cf-connecting-ip':'192.0.2.8','x-forwarded-for':'2001:db8::1, 192.0.2.3'}}),'192.0.2.8');
  assert.equal(lookupClientIp({headers:{}}),'unknown');
  t.mock.method(globalThis,'fetch',async input=>{
    const path=new URL(input).pathname;
    if (path.endsWith('/check_lookup_failure_guard')) return Response.json({blocked:false});
    if (path.endsWith('/orders')) return Response.json([{id:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',tracking_token:'tracking-token-1234567890',order_number:'123456789',service_type:'chatgpt',status:'active'}]);
    assert.fail(`Unexpected request: ${path}`);
  });
  const response={headers:{},status(code){this.code=code;return this},setHeader(key,value){this.headers[key]=value;return this},json(body){this.body=body;return this}};
  await lookup({method:'POST',headers:{host:'advpro.app',origin:'https://advpro.app','x-forwarded-for':'2001:db8::1, 192.0.2.3'},body:{orderNumber:'123456789'}},response);
  assert.equal(response.code,200);
  assert.ok(response.headers['x-request-id']);
});

test('audit log failure never changes a missing lookup into 503', async t => {
  for(const [key,value] of Object.entries({SUPABASE_URL:'https://database.example',SUPABASE_SERVICE_ROLE_KEY:'test-key'})){
    const before=process.env[key];process.env[key]=value;t.after(()=>before===undefined?delete process.env[key]:process.env[key]=before);
  }
  t.mock.method(globalThis,'fetch',async input=>{
    const path=new URL(input).pathname;
    if(path.endsWith('/audit_logs')) throw new Error('audit database down');
    if(path.endsWith('/check_lookup_failure_guard')) return Response.json({blocked:false});
    if(path.endsWith('/orders')) return Response.json([]);
    assert.fail(`Unexpected request: ${path}`);
  });
  const response={status(code){this.code=code;return this},setHeader(){return this},json(body){this.body=body;return this}};
  await lookup({method:'POST',headers:{host:'advpro.app',origin:'https://advpro.app','x-forwarded-for':'2001:db8::2, 192.0.2.3'},body:{orderNumber:'123456789'}},response);
  assert.equal(response.code,404);
});

test('a missing order is synchronized before the public portal decides where it belongs', async t => {
  for (const [key,value] of Object.entries({
    SUPABASE_URL:'https://database.example', SUPABASE_SERVICE_ROLE_KEY:'key',
    DEVICE_BINDING_SECRET:'test-secret', SALLA_WEBHOOK_SECRET:'webhook-secret',
    SALLA_MERCHANT_ID:'123', SALLA_ACCESS_TOKEN:'access-token',
  })) {
    const before=process.env[key]; process.env[key]=value;
    t.after(()=>before===undefined?delete process.env[key]:process.env[key]=before);
  }
  let saved=false;
  t.mock.method(globalThis,'fetch',async (input,options={})=>{
    const url=new URL(input), path=url.pathname;
    if(url.hostname==='api.salla.dev') {
      if(path.endsWith('/orders')) {
        assert.equal(url.searchParams.get('reference_id'),'307071297');
        return Response.json({data:[{id:42,reference_id:307071297}]});
      }
      assert.equal(path,'/admin/v2/orders/42');
      return Response.json({data:{id:42,reference_id:307071297,payment_status:'pending',
        items:[{product:{name:'Crunchyroll'}}]}});
    }
    if(path.endsWith('/take_public_rate_limit'))return Response.json(true);
    if(path.endsWith('/check_lookup_failure_guard')) {
      assert.equal(JSON.parse(options.body).p_record,false);
      return Response.json({blocked:false});
    }
    if(path.endsWith('/salla_oauth_credentials') || path.endsWith('/processed_webhook_events'))return Response.json([]);
    if(path.endsWith('/record_salla_order_snapshot')) {
      const snapshot=JSON.parse(options.body);
      assert.equal(snapshot.p_order_id,'42');
      assert.equal(snapshot.p_order_number,'307071297');
      assert.equal(snapshot.p_portal,'crunchyroll');
      saved=true;
      return Response.json('order-id');
    }
    if(path.endsWith('/orders'))return Response.json(saved ? [{
      id:'order-id',order_number:'307071297',status:'received',product_name:'Crunchyroll',
      service_type:'crunchyroll',portal_type:'crunchyroll',
    }] : []);
    assert.fail(`Unexpected request: ${path}`);
  });
  const response={status(code){this.code=code;return this},setHeader(){return this},json(body){this.body=body;return this}};
  await lookup({method:'POST',headers:{host:'advpro.app',origin:'https://advpro.app'},
    socket:{remoteAddress:'192.0.2.30'},body:{orderNumber:'307071297'}},response);
  assert.equal(saved,true);
  assert.equal(response.code,200);
  assert.equal(response.body.code,'wrong_portal');
  assert.equal(response.body.targetPortalUrl,'https://anime.advpro.app');
  assert.equal(response.body.trackingToken,undefined);
  for (const [handler,host,expected] of [
    [crunchyroll,'anime.advpro.app',403],
    [chatgpt,'gpt.advpro.app',409],
  ]) {
    saved=false;
    const reply={...response,body:undefined};
    await handler({method:'POST',query:{_route:'access'},headers:{host,origin:'https://'+host},
      socket:{remoteAddress:'192.0.2.30'},body:{orderNumber:'307071297'}},reply);
    assert.equal(saved,true);
    assert.equal(reply.code,expected);
    assert.equal(reply.body.token,undefined);
  }
});
