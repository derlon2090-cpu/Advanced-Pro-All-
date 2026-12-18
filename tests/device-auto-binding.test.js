import test from 'node:test';
import assert from 'node:assert/strict';
import verifyDevice from '../lib/verify-device-api.js';
import { issueLookupTicket } from '../lib/lookup-ticket.js';
import track from '../api/public/track.js';
import { encryptPassword } from '../lib/account-credentials.js';
import { canonicalDeviceCore } from '../lib/browser-context.js';
import { createHash } from 'node:crypto';

test('first lookup and verification issue a short handoff without binding the device', async t => {
  for (const [key,value] of Object.entries({ SUPABASE_URL:'https://db.example.test',
    SUPABASE_SERVICE_ROLE_KEY:'test-key', DEVICE_BINDING_SECRET:'test-binding-key' })) {
    const before=process.env[key]; process.env[key]=value;
    t.after(()=>before===undefined ? delete process.env[key] : process.env[key]=before);
  }
  const token='fixture-autobind-order-0001';
  const order={ id:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',status:'delivered',service_type:'chatgpt',
    customer_phone:'0501231234',locked_device_fingerprint_hash:null,device_bind_token_hash:null };
  let claims=0, cookies=0, nonce='';
  t.mock.method(globalThis,'fetch',async (input,options={})=>{
    const path=new URL(input).pathname;
    if (path.endsWith('/take_public_rate_limit')) return Response.json(true);
    if (path.endsWith('/orders')) return Response.json([order]);
    if (path.endsWith('/device_verification_nonces') && options.method==='POST') return Response.json([]);
    if (path.endsWith('/device_verification_nonces') && options.method==='PATCH') {
      const candidate=new URL(input).searchParams.get('nonce_hash');
      if (candidate===nonce) return Response.json([]);
      nonce=candidate; return Response.json([{}]);
    }
    if (path.endsWith('/claim_order_first_device')) { claims++; return Response.json({code:'OK'}); }
    if (path.endsWith('/device_access_events')) return Response.json([]);
    assert.fail('Unexpected database request: '+path);
  });
  const ticket=issueLookupTicket({headers:{}},token);
  const send=async body=>{
    const response={ code:0,headers:{},status(value){this.code=value;return this},
      setHeader(key,value){this.headers[key]=value;if(key==='Set-Cookie')cookies++;return this},
      json(value){this.data=value;return this} };
    await verifyDevice({ method:'POST',query:{},body:{token:ticket,...body},
      headers:{host:'advpro.app','user-agent':'Mozilla/5.0 Chrome/131.0',origin:'https://advpro.app'},
      socket:{remoteAddress:'192.0.2.10'} },response);
    return response;
  };
  const challenge=await send({action:'challenge'});
  assert.equal(challenge.code,200);
  const dna={physicalCoreDna:'a'.repeat(64),browserDna:'b'.repeat(64),
    physicalSignals:Object.fromEntries(['gpu','screen','platform','dpr','cores'].map(key=>[key,'a'.repeat(64)]))};
  const result=await send({action:'verify',challenge:challenge.data.challenge,handoff:true,...dna});
  assert.equal(result.code,200);
  assert.equal(result.data.state,'unbound');
  assert.match(result.data.proof,/^\d+\.[a-f0-9]{64}$/);
  assert.equal(result.data.bindAnchor,undefined);
  assert.equal(order.device_bind_token_hash,null);
  assert.equal(claims,0);
  assert.equal(cookies,0);
  const secondChallenge=await send({action:'challenge'});
  const claimed=await send({action:'verify',challenge:secondChallenge.data.challenge,phoneLast4:'1234',...dna});
  assert.equal(claimed.code,200);
  assert.equal(claimed.data.state,'trusted_first_device');
  assert.equal(claims,1);
  assert.equal(cookies,1);
});

test('vault reveal alone binds after correct phone digits and never exposes secrets on failure', async t => {
  for (const [key,value] of Object.entries({ SUPABASE_URL:'https://db.example.test',
    SUPABASE_SERVICE_ROLE_KEY:'test-key', DEVICE_BINDING_SECRET:'test-binding-key',
    CREDENTIALS_ENCRYPTION_KEY:'test-credentials-key' })) {
    const before=process.env[key];process.env[key]=value;
    t.after(()=>before===undefined?delete process.env[key]:process.env[key]=before);
  }
  const sha=value=>createHash('sha256').update(value).digest('hex');
  const ua='Mozilla/5.0 (Windows NT 10.0) Chrome/131.0';
  const hardware={screen:'1920x1080',gpu:'a'.repeat(64),timeZone:'Asia/Riyadh'};
  const clientHints={platform:''};
  const physicalSignals={gpu:hardware.gpu,screen:sha('screen:'+hardware.screen),
    platform:'b'.repeat(64),dpr:'c'.repeat(64),cores:'d'.repeat(64)};
  const dna={hardware,clientHints,physicalSignals,
    physicalCoreDna:sha(Object.keys(physicalSignals).sort().map(key=>physicalSignals[key]).join('|')),
    browserDna:sha(canonicalDeviceCore(ua,{...hardware,clientHints}))};
  const order={id:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',tracking_token:'tracking-token-1234567890',
    order_number:'307023934',service_type:'chatgpt',status:'active',payment_status:'paid',
    customer_phone:'0501234567',device_bind_token_hash:null,locked_device_fingerprint_hash:null,
    acknowledged_at:new Date().toISOString(),expires_at:new Date(Date.now()+86400000).toISOString(),
    account_assignments:[{customer_expires_at:new Date(Date.now()+86400000).toISOString(),
      email_accounts:{mailbox_alias:'account@example.test',encrypted_connection:{password:encryptPassword('test-password')}}}]};
  let claims=0,verification=0,locked=false;
  t.mock.method(globalThis,'fetch',async (input,options={})=>{
    const path=new URL(input).pathname;
    if(path.endsWith('/system_settings')) return Response.json([]);
    if(path.endsWith('/take_public_rate_limit')) return Response.json(true);
    if(path.endsWith('/orders')) return Response.json([order]);
    if(path.endsWith('/claim_order_first_device')) {
      claims++;
      const body=JSON.parse(options.body);
      if(locked) return Response.json({code:'PHONE_LAST4_LOCKED'});
      if(body.p_phone_last4!=='4567') return Response.json({code:'PHONE_LAST4_INVALID',attempts_remaining:2});
      order.device_bind_token_hash=body.p_device.token_hash;
      order.locked_device_fingerprint_hash=body.p_device.physical_hash;
      return Response.json({code:'OK'});
    }
    if(path.endsWith('/verify_order_phone_last4')) { verification++; return Response.json({status:'verified'}); }
    if(path.endsWith('/audit_logs')) return Response.json([]);
    assert.fail('Unexpected database request: '+path);
  });
  const send=async phoneLast4=>{
    const reply={headers:{},status(code){this.code=code;return this},
      setHeader(key,value){this.headers[key]=value;return this},json(data){this.data=data;return this}};
    await track({method:'POST',query:{_route:'vault-reveal',token:order.tracking_token},
      headers:{host:'advpro.app',origin:'https://advpro.app','user-agent':ua},
      socket:{remoteAddress:'192.0.2.20'},body:{...dna,phoneLast4}},reply);
    return reply;
  };
  const absent=await send('');
  assert.equal(absent.code,400);
  assert.equal(claims,0);
  const wrong=await send('0000');
  assert.equal(wrong.code,401);
  assert.equal(claims,1);
  assert.equal(wrong.data.account_password,undefined);
  assert.equal(wrong.headers['Set-Cookie'],undefined);
  locked=true;
  const blocked=await send('0001');
  assert.equal(blocked.code,423);
  assert.equal(blocked.data.account_password,undefined);
  locked=false;
  const opened=await send('4567');
  assert.equal(opened.code,200);
  assert.equal(opened.data.account_password,'test-password');
  assert.equal(verification,0);
  assert.ok(opened.headers['x-device-bind-anchor']);
  assert.match(opened.headers['Set-Cookie'],/HttpOnly/);
  assert.equal(opened.headers['Cache-Control'],'no-store, no-cache, must-revalidate, private');
});
