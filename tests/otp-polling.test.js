import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as flush} from 'node:timers/promises';
import {mountOtp,waitStatus} from '../lib/otp-client.js';
import {imapPollPlan} from '../lib/otp-gate.js';

async function portal(t,hidden=false,initial){
  const start=Date.parse('2026-12-31T10:00:00Z');
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:start});
  const elements=new Map();
  const find=selector=>{
    if(['[data-platform-fix]','[data-notice-systems]','[data-device-comparison]'].includes(selector))return null;
    if(!elements.has(selector))elements.set(selector,Object.assign(new EventTarget(),{
      querySelector:find,dataset:{},childNodes:[],classList:{add(){},remove(){},toggle(){}},
      setAttribute(){},removeAttribute(){},replaceChildren(){},append(){}
    }));
    return elements.get(selector);
  };
  globalThis.window=new EventTarget();
  globalThis.document=Object.assign(new EventTarget(),{hidden,createElement:find});
  const calls=[],restores=[],requests=[];
  let result=initial;
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    assert.match(url,/(restore|poll|request)-otp/);
    (url.includes('restore-otp')?restores:url.includes('request-otp')?requests:calls).push(Date.now()-start);
    if(typeof result==='function')return result(options.signal);
    return Response.json(result||{status:'waiting',window_started_at:new Date(start),
      server_now:new Date(),expires_at:new Date(start+180000)});
  });
  const copied=[];
  const stop=mountOtp(find('root'),'fixture',{},code=>copied.push(code),()=>{},()=>true);
  t.after(()=>{stop();delete globalThis.document;delete globalThis.window});
  await flush();
  return {calls,restores,requests,copied,find,respond:value=>{result=value},
    state:()=>find('[data-otp-panel]').dataset.state,
    async advance(ms){t.mock.timers.tick(ms);await flush()},
    async hide(value){document.hidden=value;document.dispatchEvent(new Event('visibilitychange'));await flush()}};
}

test('T=0 checks once on request, disables double submission and keeps manual checks 10s apart',async t=>{
  const p=await portal(t,false,{status:'ready_primary'});
  let release;
  p.respond(()=>new Promise(resolve=>{release=resolve}));
  const request=p.find('[data-request]'),manual=p.find('[data-refresh]');
  request.onclick();request.onclick();await flush();
  assert.equal(request.disabled,true);
  assert.match(p.find('[data-sync-text]').textContent,/الفحص الفوري/);
  assert.deepEqual(p.requests,[0]);assert.deepEqual(p.calls,[]);
  p.respond(undefined);
  release(Response.json({status:'waiting',seconds:120,window_started_at:new Date()}));
  await flush();
  assert.deepEqual(p.calls,[0]);
  assert.match(p.find('[data-sync-text]').textContent,/بانتظار وصول الرمز/);
  await p.advance(5000);await p.advance(5000);await p.advance(1000);
  manual.onclick();await flush();manual.onclick();await flush();
  assert.deepEqual(p.calls,[0,5000,10000,11000]);
  await p.advance(4000);await p.advance(5000);
  assert.equal(manual.disabled,true);
  await p.advance(1000);manual.onclick();await flush();
  assert.deepEqual(p.calls,[0,5000,10000,11000,15000,20000,21000]);
  assert.equal(waitStatus(null,34,86).help,false);
  assert.equal(waitStatus(null,35,85).help,true);
});
test('T=0 uses a valid code from Supabase without a second poll, and copies only on tap',async t=>{
  const p=await portal(t,false,{status:'ready_primary'});
  p.respond({status:'revealed',otp_code:'123456',server_now:new Date(),otp_expires_at:new Date(Date.now()+120000)});
  p.find('[data-request]').onclick();await flush();await p.advance(30000);
  assert.equal(p.state(),'revealed');assert.deepEqual(p.calls,[]);
  assert.deepEqual(p.requests,[0]);
  assert.deepEqual(p.copied,[]);
  p.find('[data-copy-code]').onclick({currentTarget:p.find('[data-copy-code]')});
  assert.deepEqual(p.copied,['123456']);
  const pressCopy=()=>p.find('[data-copy-code]').onclick({currentTarget:p.find('[data-copy-code]')});
  await p.advance(89999);pressCopy();
  assert.deepEqual(p.copied,['123456','123456']);
  await p.advance(1);pressCopy();
  assert.deepEqual(p.copied,['123456','123456']);
  assert.deepEqual(p.requests,[0]);assert.deepEqual(p.calls,[]);
});
test('DB snapshot gates first-hit, burst, calm, delivered and expired polls',()=>{
  const start=Date.now(), at=ms=>new Date(start+ms).toISOString();
  const state={status:'waiting',window_started_at:at(0),expires_at:at(120000)};
  const plan=(age,last)=>imapPollPlan({...state,server_now:at(age)},at(last));
  assert.deepEqual(plan(0,-4999),{interval:9,throttled:true});
  assert.equal(plan(0,-5000).throttled,false);
  assert.equal(plan(5000,0).throttled,true);
  assert.equal(plan(9000,0).throttled,false);
  assert.equal(plan(29999,20000).interval,9);
  assert.deepEqual(plan(30000,20000),{interval:15,throttled:true});
  assert.equal(plan(35000,20000).throttled,false);
  assert.equal(plan(120000,20000),null);
  assert.equal(imapPollPlan({...state,server_now:at(10),sealed:'private'}),null);
});
test('waiting polls every five seconds and stops at 120 seconds even against an older server',async t=>{
  const p=await portal(t);
  for(let i=0;i<240;i++)await p.advance(500);
  assert.deepEqual(p.restores,[0]);
  assert.deepEqual(p.calls,Array.from({length:23},(_,i)=>(i+1)*5000));
  assert.equal(p.state(),'window_ended');
  await p.hide(true);await p.advance(60000);await p.hide(false);
  assert.equal(p.calls.length,23);
});
test('hidden tabs abort in-flight polls, stay quiet and never resume an expired window',async t=>{
  const p=await portal(t,true);
  assert.deepEqual(p.calls,[]);
  assert.deepEqual(p.restores,[]);
  await p.hide(false);
  let signal;
  p.respond(s=>new Promise((_,reject)=>{
    signal=s;s.addEventListener('abort',()=>reject(s.reason));
  }));
  await p.advance(5000);
  await p.hide(true);
  assert.equal(signal.aborted,true);
  await p.advance(120000);await p.hide(false);
  assert.equal(p.state(),'window_ended');
  assert.deepEqual(p.calls,[5000]);
});
test('visibility only resumes the remaining active window and does not replay missed polls',async t=>{
  const p=await portal(t);
  await p.advance(4000);await p.hide(true);await p.advance(30000);
  assert.deepEqual(p.calls,[]);
  await p.hide(false);await p.advance(5000);
  assert.deepEqual(p.calls,[34000,39000]);
  await p.hide(true);await p.hide(false);await p.advance(4999);
  assert.equal(p.calls.length,2);
});
test('delivery, local code expiry and confirmation never restart automatic polling',async t=>{
  const p=await portal(t);
  p.respond({status:'revealed',otp_code:'123456',server_now:new Date(),otp_expires_at:new Date(Date.now()+3000)});
  await p.advance(5000);
  assert.equal(p.state(),'revealed');
  await p.advance(10000);await p.hide(true);await p.hide(false);
  assert.equal(p.find('[data-value]').textContent,'');
  assert.deepEqual(p.calls,[5000]);
  assert.equal(p.state(),'receipt');
  assert.equal(p.find('[data-request]').hidden,true);
  assert.equal(p.find('[data-login-record]').hidden,false);
  await p.advance(120000);await p.hide(true);await p.hide(false);
  assert.deepEqual(p.calls,[5000]);
  assert.equal(p.restores.length,1);
});
