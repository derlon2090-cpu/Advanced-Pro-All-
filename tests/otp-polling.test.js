import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as flush} from 'node:timers/promises';
import {mountOtp} from '../lib/otp-client.js';

async function portal(t,hidden=false){
  const start=Date.parse('2026-12-31T10:00:00Z');
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:start});
  const elements=new Map();
  const find=selector=>{
    if(['[data-platform-fix]','[data-notice-systems]','[data-device-comparison]'].includes(selector))return null;
    if(!elements.has(selector))elements.set(selector,Object.assign(new EventTarget(),{
      querySelector:find,dataset:{},childNodes:[],classList:{add(){},remove(){},toggle(){}},
      setAttribute(){},replaceChildren(){},append(){}
    }));
    return elements.get(selector);
  };
  globalThis.window=new EventTarget();
  globalThis.document=Object.assign(new EventTarget(),{hidden,createElement:find});
  const calls=[],restores=[];
  let result;
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    assert.match(url,/(restore|poll)-otp/);
    (url.includes('restore-otp')?restores:calls).push(Date.now()-start);
    if(typeof result==='function')return result(options.signal);
    return Response.json(result||{status:'waiting',window_started_at:new Date(start),
      server_now:new Date(),expires_at:new Date(start+180000)});
  });
  const stop=mountOtp(find('root'),'fixture',{},()=>{},()=>{},()=>true);
  t.after(()=>{stop();delete globalThis.document;delete globalThis.window});
  await flush();
  return {calls,restores,find,respond:value=>{result=value},
    state:()=>find('[data-otp-panel]').dataset.state,
    async advance(ms){t.mock.timers.tick(ms);await flush()},
    async hide(value){document.hidden=value;document.dispatchEvent(new Event('visibilitychange'));await flush()}};
}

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
  p.respond({status:'login_confirmed'});
  p.find('[data-request]').onclick();await flush();
  assert.equal(p.state(),'login_confirmed');
  await p.advance(120000);await p.hide(true);await p.hide(false);
  assert.deepEqual(p.calls,[5000]);
  assert.equal(p.restores.length,2);
});
