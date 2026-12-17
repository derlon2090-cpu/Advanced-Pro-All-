import test from 'node:test';
import assert from 'node:assert/strict';
import lookup from '../api/public/lookup.js';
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
