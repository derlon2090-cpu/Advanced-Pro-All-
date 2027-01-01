import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import {PGlite} from '@electric-sql/pglite';
import {adminBroadcast} from '../api/admin/operations.js';

const source=await readFile(new URL('../lib/admin-live-client.js',import.meta.url),'utf8');
const flush=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(t){
  t.mock.timers.enable({apis:['setInterval','setTimeout','Date'],now:100000});
  const window=new EventTarget(),document=new EventTarget(),navigator={onLine:true},sockets=[];
  class WebSocket{
    constructor(){sockets.push(this);this.readyState=1}
    send(data){this.sent=JSON.parse(data)}
    receive(event,payload,topic=this.sent.topic){this.onmessage({data:JSON.stringify({event,payload,topic})})}
    close(){this.readyState=3;this.onclose?.()}
  }
  const watch=runInNewContext(source.replace('export function','function')+';watchAdminChanges',
    {window,document,navigator,WebSocket,AbortController,setTimeout,clearTimeout,setInterval,clearInterval,Date});
  let calls=0,applied=0,expired=false;
  const state={active:()=>true,read:async()=>({}),apply:()=>applied++,expired:()=>{expired=true}};
  const client=watch({...state,read:signal=>{calls++;return state.read(signal)}});
  t.after(()=>client.stop());
  return {state,client,document,window,sockets,get counts(){return [calls,applied,expired]},async tick(ms){t.mock.timers.tick(ms);await flush()}};
}

test('one check per visible 30 seconds, pause, catch up and stop after session expiry',async t=>{
  const f=fixture(t);
  await f.tick(29999);assert.deepEqual(f.counts,[1,1,false]);
  await f.tick(1);assert.deepEqual(f.counts,[2,2,false]);
  f.document.hidden=true;f.document.dispatchEvent(new Event('visibilitychange'));
  await f.tick(90000);assert.deepEqual(f.counts,[2,2,false]);
  f.document.hidden=false;f.document.dispatchEvent(new Event('visibilitychange'));
  await f.tick(0);assert.deepEqual(f.counts,[3,3,false]);
  f.state.read=async()=>{throw Object.assign(new Error(),{status:401})};
  await f.tick(30000);await f.tick(60000);assert.deepEqual(f.counts,[4,3,true]);
});

test('broadcast burst is coalesced, reconnects, heartbeat does not read, abort ignores stale responses',async t=>{
  const f=fixture(t);
  f.state.read=async()=>({broadcast:{topic:'a'.repeat(64),key:'public'}});
  await flush();await f.tick(30000);
  const ws=f.sockets[0];ws.onopen();assert.equal(ws.sent.event,'phx_join');
  ws.receive('phx_reply',{status:'ok'});
  await f.tick(1500);
  for(let i=0;i<40;i++)ws.receive('broadcast',{event:'change'});
  await f.tick(1500);assert.deepEqual(f.counts,[4,4,false]);
  ws.receive('phx_reply',{status:'ok'},'phoenix');
  await f.tick(1000);assert.deepEqual(f.counts,[4,4,false]);
  ws.close();await f.tick(2000);assert.equal(f.sockets.length,2);
  let finish,signal;
  f.state.read=s=>new Promise(resolve=>{signal=s;finish=resolve});
  f.client.hint();await f.tick(500);f.client.hint();await f.tick(30000);
  assert.deepEqual(f.counts,[5,4,false]);
  f.document.hidden=true;f.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(signal.aborted,true);finish({});await flush();
  assert.deepEqual(f.counts,[5,4,false]);
});

test('admin broadcast rejects privileged and wrong-project keys',t=>{
  const topic='a'.repeat(64),ref='tfnhetjuteptcopgwtoj';
  const saved={...process.env};
  t.after(()=>{for(const key of ['SUPABASE_URL','SUPABASE_ANON_KEY'])if(saved[key])process.env[key]=saved[key];else delete process.env[key]});
  process.env.SUPABASE_URL='https://'+ref+'.supabase.co';
  for(const claims of [{role:'service_role',ref},{role:'anon',ref:'other'}]){
    process.env.SUPABASE_ANON_KEY='a.'+Buffer.from(JSON.stringify(claims)).toString('base64url')+'.b';
    assert.equal(adminBroadcast(topic),undefined);
  }
  process.env.SUPABASE_ANON_KEY='sb_publishable_demo';
  assert.equal(adminBroadcast(topic).topic,topic);
});

test('database scopes, no-op filters, rollback, retention, failed broadcasts and restricted privileges',async t=>{
  const pg=new PGlite();t.after(()=>pg.close());
  const sql=await readFile(new URL('../supabase/migrations/20270101235000_admin_live.sql',import.meta.url),'utf8');
  await pg.exec(`create role anon;create role authenticated;create role service_role;
    create table orders(id int,status text,updated_at timestamptz);
    create table email_accounts(imap_sync_locked_until timestamptz,imap_last_checked_at timestamptz);
    create table admin_security_alerts(is_read boolean);
    create table admin_notifications(id int,category text,severity text,title text,message text,source text,entity_type text,entity_id text,action_tab text,action_ref_id text,is_read boolean,read_at timestamptz,created_at timestamptz,updated_at timestamptz);
    create table inbound_verification_messages(id int);
    create schema realtime;create table messages(data jsonb);
    create function realtime.send(jsonb,text,text,boolean) returns void language sql as $$insert into public.messages values($1)$$;`);
  await pg.exec(sql);await pg.exec(sql);
  const read=async (alerts=null)=>(await pg.query('select admin_watch_state($1) s',[alerts])).rows[0].s;
  const first=await read();assert.deepEqual(first.notifications,[]);
  await pg.exec("begin;insert into orders values(1,'new'),(2,'new');insert into email_accounts default values;commit;");
  const second=await read(first.alerts);assert.notEqual(second.revision,first.revision);
  assert.equal(second.notifications,undefined);
  assert.deepEqual((await pg.query('select * from messages')).rows,[{data:{}}]);
  await pg.exec("update orders set updated_at=now();update email_accounts set imap_sync_locked_until=now(),imap_last_checked_at=now();begin;delete from orders;rollback;");
  assert.deepEqual(await read(first.alerts),second);
  await pg.exec("insert into admin_notifications(id,is_read,severity) values(1,false,'critical');insert into admin_security_alerts values(false);insert into inbound_verification_messages values(3)");
  const changed=await read(first.alerts);
  assert.equal(changed.revision,second.revision);assert.notEqual(changed.mail,second.mail);
  assert.equal(changed.security_unread,1);assert.equal(changed.unread_count,1);assert.equal(changed.critical_unread,true);
  assert.equal((await read(changed.alerts)).notifications,undefined);
  await pg.exec("drop table messages; update orders set status='delivered';");
  const delivered=await read();
  assert.notEqual(delivered.revision,second.revision);
  await pg.exec("update admin_change_marks set recorded_at=now()-interval '3 days'");
  await pg.exec(sql.split('$job$')[1]);assert.deepEqual(await read(),delivered);
  for(const role of ['anon','authenticated']){
    await pg.exec('set role '+role);
    await assert.rejects(pg.exec('select admin_watch_state()'),/permission denied/);
    await assert.rejects(pg.exec('select * from admin_change_channel'),/permission denied/);
    await pg.exec('reset role');
  }
});
