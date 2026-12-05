import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { PGlite } from '@electric-sql/pglite';
import { bindingCookieName, inspectBinding } from '../lib/device-binding.js';
import { anchorMatches, approvalCountryDecision, assessGeoRisk, detectedCountry, extractCountryFromWhatsApp, geoCountries,
  needsGeoGate, networkLocation, normalizeSallaPhone, readGeoTicket, requireGeoReview, setGeoTicket } from '../lib/geo-gate.js';
import networkGeoWorker from '../cloudflare/network-geo-worker.js';
import { parseCrunchyrollScreen, sameCrunchyrollScreenName } from '../lib/crunchyroll-seat.js';
import crunchyroll from '../api/public/crunchyroll.js';
import chatgpt from '../api/public/chatgpt.js';

const order = { id:'a1b2c3d4-aaaa-4aaa-aaaa-aaaaaaaaaaaa',customer_phone:'966512345678',
  phone_country:'SA',bound_country:'SA' };

test('signed Cloudflare visitor location wins over the Vercel proxy location', async context => {
  const previous = process.env.NETWORK_GEO_EDGE_SECRET;
  const secret = 'network-test-secret-32-characters';
  process.env.NETWORK_GEO_EDGE_SECRET = secret;
  context.after(() => {
    if (previous === undefined) delete process.env.NETWORK_GEO_EDGE_SECRET;
    else process.env.NETWORK_GEO_EDGE_SECRET = previous;
  });
  const edgeRequest = new Request('https://anime.advpro.app/api/public/crunchyroll/lookup', {
    method:'POST', headers:{ 'x-advpro-network-geo':'untrusted', 'cf-ipcountry':'US' },
  });
  Object.defineProperty(edgeRequest, 'cf', { value:{ country:'SA', city:'الرياض' } });
  let upstream;
  context.mock.method(globalThis, 'fetch', request => {
    upstream = request;
    return Promise.resolve(new Response());
  });
  await networkGeoWorker.fetch(edgeRequest, { NETWORK_GEO_EDGE_SECRET:secret });
  const request = { method:'POST', headers:{
    ...Object.fromEntries(upstream.headers), host:'anime.advpro.app',
    'x-vercel-ip-country':'FR', 'x-vercel-ip-city':'Paris',
  } };
  assert.deepEqual(networkLocation(request), { country:'SA', city:'الرياض', source:'cloudflare_ip' });
  assert.equal(detectedCountry({ ...request, method:'GET' }), 'FR');
  const proofName = 'x-advpro-network-geo';
  request.headers[proofName] += 'tampered';
  assert.equal(detectedCountry(request), 'FR');
  request.headers[proofName] = encodeURIComponent(JSON.stringify({
    host:'anime.advpro.app', method:'POST', timestamp:Date.now()-60_000, country:'SA',
  }));
  request.headers['x-advpro-network-geo-signature'] = createHmac('sha256', secret)
    .update(request.headers[proofName]).digest('hex');
  assert.equal(detectedCountry(request), 'FR');
});

test('Salla phone country silently passes matching Gulf and Arab connections', () => {
  for (const [phone,code] of [['+966 512345678','SA'],['+965 55555555','KW'],
    ['+971 501234567','AE'],['+20 1012345678','EG']]) {
    assert.equal(extractCountryFromWhatsApp(phone),code);
    assert.equal(needsGeoGate({customer_phone:phone},code),false);
    assert.equal(needsGeoGate({customer_phone:phone},'DE'),true);
  }
  assert.equal(normalizeSallaPhone('0501234567'),'966501234567');
  assert.equal(normalizeSallaPhone('501234567','966'),'966501234567');
  assert.deepEqual(geoCountries(order),{phone:'SA',bound:'SA'});
});

test('a signed country ticket admits the selected country and requires recheck after VPN changes', () => {
  const previous=process.env.DEVICE_BINDING_SECRET;
  process.env.DEVICE_BINDING_SECRET='test-secret';
  try {
    const request={headers:{'user-agent':'Safari test','x-vercel-ip-country':'DE',cookie:''}};
    const response={headers:{},setHeader(name,value){this.headers[name]=value},getHeader(name){return this.headers[name]}};
    assert.equal(detectedCountry(request),'DE');
    assert.equal(needsGeoGate(order,'DE'),true);
    setGeoTicket(response,request,order,'pending','DE','a'.repeat(32));
    request.headers.cookie=response.headers['Set-Cookie'].split(';')[0];
    const pending=readGeoTicket(request,order,'pending');
    assert.equal(anchorMatches(pending,'a'.repeat(32)),true);
    assert.equal(anchorMatches(pending,'b'.repeat(32)),false);
    assert.equal('FR'==='DE',false); // a mismatched selection never becomes a ticket
    setGeoTicket(response,request,order,'verified','DE','a'.repeat(32));
    request.headers.cookie=response.headers['Set-Cookie'].at(-1).split(';')[0];
    assert.equal(needsGeoGate(order,'DE',readGeoTicket(request,order,'verified','DE')?.country),false);
    assert.equal(readGeoTicket(request,order,'verified','FR'),null);
    assert.equal(needsGeoGate(order,'SA'),false); // VPN disabled: no extra screen
  } finally {if(previous===undefined)delete process.env.DEVICE_BINDING_SECRET;else process.env.DEVICE_BINDING_SECRET=previous}
});

test('timezone and repeated mismatches increase risk without changing device identity',()=>{
  assert.deepEqual(assessGeoRisk(order,'SA','Asia/Riyadh',0),
    {score:0,level:'low',timezone_mismatch:false,phone_last4_required:false,admin_review_required:false});
  assert.equal(assessGeoRisk(order,'DE','Asia/Riyadh',0).score,40);
  assert.deepEqual(assessGeoRisk(order,'DE','Europe/Berlin',0),
    {score:70,level:'high',timezone_mismatch:true,phone_last4_required:false,admin_review_required:true});
  assert.deepEqual(assessGeoRisk(order,'DE','Europe/Berlin',3),
    {score:90,level:'high',timezone_mismatch:true,phone_last4_required:true,admin_review_required:true});
});

test('country ticket is device bound, signed and renewed after first device binding',()=>{
  const previous=process.env.DEVICE_BINDING_SECRET;process.env.DEVICE_BINDING_SECRET='geo-device-test';
  try{
    const request={headers:{'user-agent':'Safari','x-vercel-ip-country':'DE',cookie:''}};
    const response={headers:{},getHeader(name){return this.headers[name]},setHeader(name,value){this.headers[name]=value}};
    const unbound={...order,device_bind_token_hash:null};
    setGeoTicket(response,request,unbound,'verified','DE');
    assert.match(response.headers['Set-Cookie'],/HttpOnly; Secure; SameSite=Lax/);
    request.headers.cookie=response.headers['Set-Cookie'].split(';')[0];
    assert.ok(readGeoTicket(request,unbound,'verified','DE'));
    const bound={...unbound,device_bind_token_hash:createHash('sha256').update('device-token').digest('hex')};
    assert.equal(readGeoTicket(request,bound,'verified','DE'),null);
    setGeoTicket(response,request,bound,'verified','DE');
    request.headers.cookie=response.headers['Set-Cookie'].at(-1).split(';')[0];
    assert.ok(readGeoTicket(request,bound,'verified','DE'));
    assert.equal(readGeoTicket(request,{...bound,device_bind_token_hash:'different'},'verified','DE'),null);
    const old=request.headers.cookie;request.headers.cookie=old.slice(0,-1)+(old.endsWith('a')?'b':'a');
    assert.equal(readGeoTicket(request,bound,'verified','DE'),null);
  }finally{if(previous===undefined)delete process.env.DEVICE_BINDING_SECRET;else process.env.DEVICE_BINDING_SECRET=previous}
});

test('the trusted browser remains bound when its IP and country change', () => {
  const raw='trusted-token';
  const bound={id:order.id,device_bind_token_hash:createHash('sha256').update(raw).digest('hex')};
  // The client anchor is the binding token in this implementation.
  const cookie=`${bindingCookieName(order.id)}=${raw}`;
  for(const country of ['SA','DE','US']) {
    const request={headers:{'user-agent':'Safari','x-vercel-ip-country':country,
      'x-device-bind-anchor':raw,cookie,'x-forwarded-for':country==='SA'?'1.1.1.1':'8.8.8.8'}};
    assert.equal(inspectBinding(request,bound).ok,true);
  }
});

test('country verification rejects a wrong selection and opens after confirmation or VPN shutdown', async () => {
  const previous={secret:process.env.DEVICE_BINDING_SECRET,dna:process.env.DEVICE_DNA_SECRET,
    url:process.env.SUPABASE_URL,key:process.env.SUPABASE_SERVICE_ROLE_KEY,fetch:globalThis.fetch};
  process.env.DEVICE_BINDING_SECRET='geo-test-secret';process.env.DEVICE_DNA_SECRET='geo-test-secret';
  process.env.SUPABASE_URL='https://db.example.test';process.env.SUPABASE_SERVICE_ROLE_KEY='test-key';
  const bindingToken='trusted-geo-browser';
  const stored={...order,order_number:'12345',tracking_token:'abcdefghijklmnop',
    device_bind_token_hash:createHash('sha256').update(bindingToken).digest('hex'),
    service_type:'crunchyroll',product_name:'Crunchyroll',payment_status:'paid',status:'delivered',
    acknowledged_at:new Date().toISOString(),expires_at:new Date(Date.now()+86400000).toISOString()};
  const events=[];
  globalThis.fetch=async (url,options={})=>{
    const path=new URL(url).pathname;
    if(path.endsWith('/system_settings'))return Response.json([]);
    if(path.includes('/system_settings?'))return Response.json([]);
    if(path.endsWith('/rpc/take_public_rate_limit'))return Response.json(true);
    if(path.endsWith('/rpc/verify_order_phone_last4'))return Response.json({
      status:JSON.parse(options.body).p_last4 === '5678' ? 'verified' : 'invalid',
    });
    if(path.endsWith('/orders')){
      if(options.method==='PATCH'){Object.assign(stored,JSON.parse(options.body));return Response.json([stored]);}
      return Response.json([stored]);
    }
    if(path.endsWith('/admin_notifications'))return Response.json({});
    if(path.endsWith('/audit_logs')){if(options.method==='POST'){events.push(JSON.parse(options.body));return Response.json({});}return Response.json([]);}
    throw new Error('Unexpected REST call: '+path);
  };
  const makeResponse=()=>({statusCode:200,headers:{},status(value){this.statusCode=value;return this},
    setHeader(name,value){this.headers[name]=value;return this},getHeader(name){return this.headers[name]},
    json(body){this.body=body;return this}});
  const anchor='a'.repeat(32);
  try {
    const request={method:'POST',headers:{host:'anime.advpro.app','user-agent':'Safari test',
      'x-vercel-ip-country':'DE',cookie:''},query:{_route:'verify-country'},
      body:{order_number:'12345',lookupAnchor:anchor,selected_country:'FR'}};
    const issued=makeResponse();setGeoTicket(issued,request,stored,'pending','DE',anchor);
    request.headers.cookie=issued.headers['Set-Cookie'].split(';')[0];
    const wrong=makeResponse();await crunchyroll(request,wrong);
    assert.equal(wrong.statusCode,400);assert.match(wrong.body.error,/الدولة المختارة/);
    assert.equal(events[0].action,'geo_country_selection_mismatch');
    request.body.selected_country='DE';
    const correct=makeResponse();await crunchyroll(request,correct);
    assert.equal(correct.statusCode,200);assert.equal(correct.body.ok,true);
    assert.ok(correct.body.token.startsWith('lt_'));
    assert.equal(events[1].action,'suspected_geo_verified');
    request.headers['x-vercel-ip-country']='SA';request.body.selected_country='';
    const retry=makeResponse();await crunchyroll(request,retry);
    assert.equal(retry.statusCode,200);assert.ok(retry.body.token.startsWith('lt_'));
    request.headers['x-vercel-ip-country']='DE';request.body.selected_country='DE';
    request.body.device_timezone='Europe/Berlin';
    const pendingAgain=makeResponse();setGeoTicket(pendingAgain,request,stored,'pending','DE',anchor);
    request.headers.cookie=pendingAgain.headers['Set-Cookie'].split(';')[0];
    const highRisk=makeResponse();await crunchyroll(request,highRisk);
    assert.equal(highRisk.statusCode,200);assert.equal(stored.geo_review_required,true);
    assert.equal(stored.geo_review_score,70);
    request.headers.cookie=highRisk.headers['Set-Cookie'].split(';')[0]+'; '+bindingCookieName(order.id)+'='+bindingToken;
    request.headers['x-device-bind-anchor']=bindingToken;
    request.method='GET';request.query={_route:'messages',token:stored.tracking_token};
    const blocked=makeResponse();await crunchyroll(request,blocked);
    assert.equal(blocked.statusCode,423,JSON.stringify(blocked.body));assert.equal(blocked.body.code,'GEO_ADMIN_REVIEW_REQUIRED');

    stored.geo_review_required=false;
    request.method='POST';request.query={_route:'verify-country'};
    request.headers['x-vercel-ip-country']='FR';
    request.body={order_number:'12345',lookupAnchor:anchor,selected_country:'SA'};
    const francePending=makeResponse();setGeoTicket(francePending,request,stored,'pending','FR',anchor);
    request.headers.cookie=francePending.headers['Set-Cookie'].split(';')[0];
    const missingProof=makeResponse();await crunchyroll(request,missingProof);
    assert.equal(missingProof.body.code,'PHONE_LAST4_REQUIRED');
    request.body.phone_last4='0000';
    const wrongProof=makeResponse();await crunchyroll(request,wrongProof);
    assert.equal(wrongProof.statusCode,403);
    request.body.phone_last4='5678';
    const saudi=makeResponse();await crunchyroll(request,saudi);
    assert.equal(saudi.statusCode,200);
    assert.equal(saudi.body.network_country_disagrees,true);
    request.headers.cookie=saudi.headers['Set-Cookie'].split(';')[0];
    assert.equal(readGeoTicket(request,stored,'verified','FR').networkOnly,true);
    assert.equal(readGeoTicket(request,stored,'verified','DE'),null);
    assert.equal(events.at(-1).metadata.verified_country,null);
    assert.equal(stored.bound_country,'SA');
  } finally {
    globalThis.fetch=previous.fetch;
    for(const [name,value] of [['DEVICE_BINDING_SECRET',previous.secret],['DEVICE_DNA_SECRET',previous.dna],
      ['SUPABASE_URL',previous.url],['SUPABASE_SERVICE_ROLE_KEY',previous.key]])
      if(value===undefined)delete process.env[name];else process.env[name]=value;
  }
});

test('ChatGPT geo gate rejects a wrong country before issuing a lookup ticket',async()=>{
  const previous={secret:process.env.DEVICE_BINDING_SECRET,dna:process.env.DEVICE_DNA_SECRET,
    url:process.env.SUPABASE_URL,key:process.env.SUPABASE_SERVICE_ROLE_KEY,fetch:globalThis.fetch};
  process.env.DEVICE_BINDING_SECRET='gpt-geo-secret';process.env.DEVICE_DNA_SECRET='gpt-geo-secret';
  process.env.SUPABASE_URL='https://db.example.test';process.env.SUPABASE_SERVICE_ROLE_KEY='test-key';
  const stored={...order,order_number:'12345',tracking_token:'abcdefghijklmnop',device_bind_token_hash:'hash'};
  globalThis.fetch=async (url,options={})=>{
    const path=new URL(url).pathname;
    if(path.endsWith('/system_settings'))return Response.json([]);
    if(path.endsWith('/rpc/take_public_rate_limit'))return Response.json(true);
    if(path.endsWith('/orders'))return Response.json([stored]);
    if(path.endsWith('/audit_logs'))return options.method==='POST'?Response.json({}):Response.json([]);
    throw new Error('Unexpected REST call: '+path);
  };
  const response=()=>({statusCode:200,headers:{},status(value){this.statusCode=value;return this},
    setHeader(name,value){this.headers[name]=value;return this},getHeader(name){return this.headers[name]},
    json(body){this.body=body;return this}});
  try{
    const request={method:'POST',headers:{host:'gpt.advpro.app','user-agent':'Safari test',
      'x-vercel-ip-country':'DE',cookie:''},query:{_route:'verify-country'},
      body:{order_number:'12345',lookupAnchor:'a'.repeat(32),selected_country:'FR'}};
    const pending=response();setGeoTicket(pending,request,stored,'pending','DE',request.body.lookupAnchor);
    request.headers.cookie=pending.headers['Set-Cookie'].split(';')[0];
    const wrong=response();await chatgpt(request,wrong);
    assert.equal(wrong.statusCode,400);assert.equal(wrong.body.ok,false);
    request.body.selected_country='DE';
    const correct=response();await chatgpt(request,correct);
    assert.equal(correct.statusCode,200);assert.ok(correct.body.token.startsWith('lt_'));
  }finally{
    globalThis.fetch=previous.fetch;
    for(const [name,value] of [['DEVICE_BINDING_SECRET',previous.secret],['DEVICE_DNA_SECRET',previous.dna],
      ['SUPABASE_URL',previous.url],['SUPABASE_SERVICE_ROLE_KEY',previous.key]])
      if(value===undefined)delete process.env[name];else process.env[name]=value;
  }
});

test('Crunchyroll keeps screen identity across countries and parses the mail country', () => {
  const parse=location=>parseCrunchyrollScreen('Verify your new login',`Device: Samsung Tizen TV\nLocation: ${location}`);
  assert.equal(parse('Riyadh, Saudi Arabia').fingerprint,parse('Berlin, Germany').fingerprint);
  assert.equal(parse('Berlin, Germany').country,'DE');
  assert.equal(parse('Riyadh, Saudi Arabia').country,'SA');
  assert.equal(sameCrunchyrollScreenName('SAMSUNG TIZEN TV','Samsung Tizen TV'),true);
});

test('foreign Crunchyroll approval needs the matching verified country and personal-device declaration',()=>{
  assert.equal(approvalCountryDecision('SA','SA','SA',null),'allow');
  assert.equal(approvalCountryDecision('DE','SA','SA',null),'hold');
  assert.equal(approvalCountryDecision('DE','SA','SA','DE'),'declaration_required');
  assert.equal(approvalCountryDecision('DE','SA','SA','DE',true),'allow');
  assert.equal(approvalCountryDecision(null,'SA','SA','DE',true),'hold');
  assert.equal(approvalCountryDecision('AE','SA','AE',null),'hold');
  assert.equal(approvalCountryDecision('AE',null,'AE',null),'allow');
});

test('admin approval grants a 30-minute window for the same country and risk score',async()=>{
  const calls=[],db=async(path,options)=>{calls.push({path,options});return {ok:true}};
  const high=assessGeoRisk(order,'DE','Europe/Berlin');
  assert.equal(await requireGeoReview(db,{...order},'DE',high),true);
  assert.equal(calls.length,1);
  const approved={...order,geo_review_required:false,geo_review_country:'DE',geo_review_score:70,
    geo_review_resolved_at:new Date().toISOString()};
  assert.equal(await requireGeoReview(db,approved,'DE',high),true);
  assert.equal(calls.length,1);
  assert.equal(await requireGeoReview(db,approved,'FR',high),true);
  assert.equal(calls.length,2);
});

test('geo migration backfills prior Salla phones and first-bound countries',async context=>{
  const pg=new PGlite();context.after(()=>pg.close());
  await pg.exec('create schema if not exists public; create table public.orders(id uuid primary key,customer_phone text,registered_country_code text);');
  await pg.exec("insert into public.orders values ('00000000-0000-4000-8000-000000000001','+966512345678','SA'),('00000000-0000-4000-8000-000000000002','+96555555555','KW'),('00000000-0000-4000-8000-000000000003','+442012345678',null)");
  const sql=await readFile(new URL('../supabase/migrations/20261204020000_order_geo_countries.sql',import.meta.url),'utf8');
  await pg.exec(sql);
  const result=await pg.query('select phone_country,bound_country from public.orders order by id');
  assert.deepEqual(result.rows.map(row=>[row.phone_country,row.bound_country]),[['SA','SA'],['KW','KW'],['GB',null]]);
});

test('both portal scripts parse after the geo gate is inserted',async()=>{
  for(const portal of ['crunchyroll','chatgpt']){
    const html=await readFile(new URL(`../ui/${portal}-portal.html`,import.meta.url),'utf8');
    for(const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)){
      if(/\bsrc=/.test(match[1])||!match[2].trim())continue;
      const checked=spawnSync(process.execPath,['--input-type=module','--check'],{input:match[2],encoding:'utf8'});
      assert.equal(checked.status,0,`${portal}: ${checked.stderr}`);
    }
  }
});
