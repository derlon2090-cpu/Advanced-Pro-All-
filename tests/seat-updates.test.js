import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {watchSeatUpdates} from '../lib/seat-updates-client.js';

const nonce='a'.repeat(64);
const config={topic:createHash('sha256').update(nonce).digest('hex'),key:'sb_publishable_test'};
const flush=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(t){
  const sockets=[];
  class Socket {
    constructor(){sockets.push(this);this.readyState=1}
    send(){}
    close(){this.readyState=3}
    joined(){return this.onmessage({data:JSON.stringify({topic:'realtime:'+config.topic,event:'phx_reply',payload:{status:'ok'}})})}
    change(topic=config.topic){return this.onmessage({data:JSON.stringify({topic:'realtime:'+topic,event:'broadcast',payload:{event:'change',payload:{nonce}}})})}
  }
  for(const [name,value] of Object.entries({document:Object.assign(new EventTarget(),{hidden:false}),window:new EventTarget(),WebSocket:Socket})){
    const old=Object.getOwnPropertyDescriptor(globalThis,name);
    Object.defineProperty(globalThis,name,{value,configurable:true});
    t.after(()=>{if(old)Object.defineProperty(globalThis,name,old);else delete globalThis[name]});
  }
  const hide=value=>{document.hidden=value;document.dispatchEvent(new Event('visibilitychange'))};
  return {sockets,hide};
}
test('a healthy idle tab and a disposed order make zero requests',async t=>{
  const {sockets,hide}=fixture(t);
  let reads=0;
  const stop=watchSeatUpdates(config,()=>{reads++;return false});
  t.after(stop);
  const [socket]=sockets;
  socket.joined();
  hide(true);hide(false);
  socket.change('another-seat');
  await flush();
  assert.equal(reads,0);
  stop();
  socket.change();
  hide(true);hide(false);
  await flush();
  assert.equal(reads,0);
  assert.equal(sockets.length,1);
  assert.equal(socket.readyState,3);
});
test('a lost connection reconciles once when visible and never opens a request window',async t=>{
  const {sockets,hide}=fixture(t);
  let reads=0;
  const stop=watchSeatUpdates(config,()=>{reads++;return true});
  t.after(stop);
  sockets[0].joined();
  hide(true);
  sockets[0].onclose();
  assert.equal(reads,0);
  hide(false);
  sockets[1].joined();
  sockets[1].joined();
  await flush();
  assert.equal(reads,1);
  assert.equal(sockets[1].readyState,3);
});

test('a notification in a hidden tab waits for visibility and deduplicates on resume',async t=>{
  const {sockets,hide}=fixture(t);
  let reads=0;
  const stop=watchSeatUpdates(config,()=>{reads++;return true});
  try{
    sockets[0].joined();
    hide(true);
    await Promise.all([sockets[0].change(),sockets[0].change()]);
    assert.equal(reads,0);
    hide(false);
    await flush();
    assert.equal(reads,1);
  }finally{stop()}
});
