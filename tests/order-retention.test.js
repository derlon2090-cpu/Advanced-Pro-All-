import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

test('order archive: full grace periods, atomic restore, expiry exemption and final purge',async t=>{
  const db=new PGlite();
  t.after(()=>db.close());
  const sql=await readFile(new URL('../supabase/migrations/20261221160000_order_retention.sql',import.meta.url),'utf8');
  await db.exec(`
    create role anon;create role authenticated;create role service_role;
    create type order_status as enum ('active','expired','cancelled','suspended','failed','suspended_security','delivered');
    create table orders(id uuid primary key default gen_random_uuid(),status order_status default 'active',
      expires_at timestamptz,starts_at timestamptz,warranty_expires_at timestamptz,payment_status text default 'paid',updated_at timestamptz);
    create table account_assignments(order_id uuid references orders);
    create table security_notifications(order_id uuid references orders);
    create table order_invite_rewards(referrer_order_id uuid references orders);
    create table unused_coupons(assigned_to uuid references orders);
    create table admin_notifications(entity_id uuid,entity_type text);
    create table order_reviews(order_id uuid references orders on delete cascade);
  `);
  await db.exec(sql);
  const query=async (q,...params)=>(await db.query(q,params)).rows[0];
  const action=async(id,kind)=>(await query('select admin_order_archive($1,$2) as result',id,kind)).result;
  const get=id=>query('select *,extract(epoch from purge_at-archived_at)/86400 as days from orders where id=$1',id);
  const add=async days=>(await query("insert into orders(expires_at) values(now()+$1*interval '1 day') returning id",days)).id;
  const run=()=>db.exec('select run_order_retention()');
  const live=await add(15), recent=await add(-29),expired=await add(-31),old=await add(-120);
  assert.equal(await action(live,'archive'),'archived');
  assert.equal(await action(live,'archive'),'already_archived');
  assert.equal(Number((await get(live)).days),10);
  assert.equal((await get(live)).status,'suspended');
  await run();
  assert.equal((await get(recent)).archived_at,null);
  for(const id of [expired,old])assert.equal(Number((await get(id)).days),30);
  assert.equal(await action(expired,'restore'),'restored');
  assert.equal(await action(live,'restore'),'restored');
  await run();
  assert.equal((await get(expired)).archived_at,null);
  assert.equal((await get(expired)).status,'expired');
  assert.equal((await get(live)).status,'active');
  await action(live,'archive');
  for(const id of [old,live]){
    for(const name of ['order_reviews','account_assignments','unused_coupons','order_invite_rewards','security_notifications'])
      await query('insert into '+name+' values($1)',id);
    await query("update orders set archived_at=archived_at-interval '31 days',purge_at=purge_at-interval '31 days' where id=$1",id);
    assert.equal(await action(id,'restore'),'too_late');
  }
  await run();
  assert.equal(await get(old),undefined);
  assert.equal(await get(live),undefined);
  assert.equal((await query('select count(*) from orders')).count,2);
});

test('newest first, remaining time sort, active five-day limit and search',async()=>{
  const html=await readFile(new URL('../ui/admin-dashboard.html',import.meta.url),'utf8');
  const fn=runInNewContext(html.slice(html.indexOf('  function sortedOrders('),html.indexOf('  function renderOrders('))+';sortedOrders',{
    orderActive:(o,now)=>o.status==='active'&&Date.parse(o.expires_at)>now
  });
  const now=Date.now(),day=86400000;
  const orders=[-1,5,6,4,2].map((n,i)=>({status:i===3?'suspended':'active',order_number:i+1,created_at:new Date(now+i*day).toISOString(),expires_at:new Date(now+n*day).toISOString()}));
  const list=options=>fn({orders},{query:'',...options},'',now).map(o=>o.order_number).join(',');
  assert.equal(list({}),'5,4,3,2,1');
  assert.equal(list({soonOnly:true}),'5,2');
  assert.equal(list({orderSort:'long',soonOnly:true}),'2,5');
  assert.equal(list({orderSort:'short'}),'1,5,4,2,3');
  assert.equal(list({soonOnly:true,query:'suspended'}),'');
});
