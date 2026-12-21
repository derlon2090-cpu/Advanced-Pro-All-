import test from 'node:test';
import assert from 'node:assert/strict';
import {authenticator} from '../lib/admin-authenticator.js';
import {manageLinks,serveGenerator} from '../lib/generator-link.js';
import {readFile} from 'node:fs/promises';
import {webcrypto} from 'node:crypto';
import {generateTotp} from '../lib/totp.js';

const key='GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
process.env.CREDENTIALS_ENCRYPTION_KEY='fixture';
process.env.DEVICE_BINDING_SECRET='test-local';
test('only the owner can revoke a temporary generator and expired or revoked links return 404',async()=>{
  let row,status,body;
  const res={setHeader(){},status(code){status=code;return this},json(v){body=v},send(v){body=v}};
  const id='00000000-1111-2222-3333-444444444444';
  const db=async(path,o={})=>{
    if(o.method==='POST')row={id,...JSON.parse(o.body)};
    if(o.method==='DELETE'&&path.includes('owner_email=eq.owner&'))row=null;
    if(path.includes('token_digest=eq.')&&(!row||!path.includes(row.token_digest)))return Response.json([]);
    return Response.json(row?[row]:[]);
  };
  for(const minutes of [0,10081,1.5]){
    await manageLinks({action:'link',minutes},'owner',db,res);assert.equal(status,400);
  }
  await manageLinks({action:'link',minutes:60},'owner',db,res);
  const ticket=new URL(body.url).searchParams.get('ticket');
  assert.ok(!JSON.stringify(row).includes(ticket));
  assert.ok(Math.abs(body.expires_at-Date.now()-3600000)<1000);
  const visit=async token=>{await serveGenerator({method:'GET',query:{ticket:token}},res,db);return status};
  assert.equal(await visit(ticket),200);
  assert.equal(await visit(ticket+'!'),404);
  await manageLinks({action:'revoke',id},'other',db,res);
  assert.equal(await visit(ticket),200);
  await manageLinks({action:'revoke',id},'owner',db,res);
  assert.equal(await visit(ticket),404);
  await manageLinks({action:'link',minutes:5},'owner',db,res);
  row.expires_at=new Date(Date.now()-1).toISOString();
  assert.equal(await visit(new URL(body.url).searchParams.get('ticket')),404);
});
test('six digit browser and server codes agree with all RFC 6238 SHA1 cases and roll over together',async()=>{
 let now;
 const source=await readFile('ui/local-key.js','utf8');
 const make=await Function('syncedTime','crypto',source+';return localKey')(()=>now,webcrypto)(key);
 for(const [time,expected] of [[59,'287082'],[1111111109,'081804'],[1111111111,'050471'],[1234567890,'005924'],[2000000000,'279037'],[20000000000,'353130']]){
   now=time*1000;
   assert.equal((await make()).code,expected);
   assert.equal(generateTotp(key,{timestamp:now}).code,expected);
 }
 for(now of [59999,60000,60001,89999,90000]){
   const {code,expires_at}=await make();
   assert.equal(code,generateTotp(key,{timestamp:now}).code);
   assert.equal(expires_at,Math.floor(now/30000)*30000+30000);
 }
});
test('encrypted numbered accounts disclose only the requested values',async()=>{
 const id='00000000-1111-2222-3333-444444444444';
 let row={id,account_no:1,has_totp:true},status,allowed=true;
 const db=async(path,options={})=>{
   if(path.startsWith('rpc/'))return Response.json(allowed);
   if(options.body)Object.assign(row,JSON.parse(options.body));
   if(options.method!=='POST')assert.match(path,/owner_email=eq.test%40example.org/);
   return Response.json([row]);
 };
 const res={setHeader(k,v){assert.match(v,/no-store/)},status(s){status=s;return this},json(v){return v}};
 const send=body=>authenticator({headers:{'x-forwarded-for':'127.0.0.1'},body,method:body?'POST':'GET'},res,db,'test@example.org');
 const record={action:'save',site:'demo',email:'sample@example.com',password:'fixture-password',secret:key,imap:'example-password'};
 assert.equal((await send(record)).account_no,1);
 for(const value of [record.email,key,record.imap,record.password])assert.ok(!JSON.stringify(row).includes(value));
 assert.deepEqual((await send()).entries,[{email:record.email,id,account_no:1,has_totp:true}]);
 const code=await send({action:'code',id});
 assert.match(code.code,/^\d{6}$/);
 assert.equal(code.secret,undefined);
 for(const action of ['unlock','save','remove']){
   await send({action,id,unlock:'wrong'});assert.equal(status,403);
 }
 assert.deepEqual(await send({action:'unlock',id,unlock:record.password}),{secret:key,site:'demo',imap:record.imap});
 allowed=false;await send({action:'unlock',id,unlock:record.password});assert.equal(status,429);
 await send({action:'reveal',id});assert.equal(status,400);
});
