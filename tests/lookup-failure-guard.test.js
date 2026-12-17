import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

test('database guard blocks five misses, three close numbers, and fifteen prefix misses', async () => {
  const db=new PGlite();
  try {
    await db.exec("create role anon; create role authenticated; create role service_role; create table public.audit_logs(id bigint generated always as identity primary key,actor_type text,action text,entity_type text,metadata jsonb);");
    await db.exec(await readFile(new URL('../supabase/migrations/20261217020000_lookup_failure_guard.sql',import.meta.url),'utf8'));
    const hash=n=>n.toString(16).padStart(64,'0');
    const call=async(ip,prefix,n,record=true)=>{
      const result=await db.query('select public.check_lookup_failure_guard($1,$2,$3,$4) as state',[hash(ip),hash(prefix),String(n),record]);
      return result.rows[0].state;
    };
    for(let i=1;i<=4;i++) assert.equal((await call(1,100,300000000+i*100)).blocked,false);
    assert.equal((await call(1,100,300000500)).blocked,true);
    assert.equal((await call(1,100,300001000,false)).blocked,true);
    assert.equal((await call(2,200,307023934)).blocked,false);
    assert.equal((await call(2,200,307023935)).blocked,false);
    assert.equal((await call(2,200,307023936)).blocked,true);
    const audit=await db.query("select action from public.audit_logs where action='sequential_order_probe'");
    assert.ok(audit.rows.length>0);
    for(let i=0;i<14;i++) assert.equal((await call(1000+i,300,400000000+i*100)).blocked,false);
    assert.equal((await call(1014,300,400001400)).blocked,true);
  } finally { await db.close(); }
});

test('Vercel API function count stays within the eleven-function limit', async () => {
  const api=new URL('../api/',import.meta.url);
  async function count(dir) {
    let total=0;
    for(const entry of await readdir(dir,{withFileTypes:true})) {
      if(entry.isDirectory()) total+=await count(new URL(entry.name+'/',dir));
      else if(entry.name.endsWith('.js')) total++;
    }
    return total;
  }
  assert.ok((await count(api))<=11);
});

test('vault and transfer share one permanent three-attempt phone lock', async () => {
  const db=new PGlite();
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role;
      create table public.orders(id uuid primary key,order_number text,salla_reference_id text,
        salla_order_id text,customer_phone text,tracking_token text);
      create table public.processed_webhook_events(provider text,event_id text,primary key(provider,event_id));
      create table public.order_phone_verification_locks(order_id uuid primary key references public.orders(id),
        failed_attempts integer not null default 0 check(failed_attempts between 0 and 5),locked_until timestamptz,updated_at timestamptz default now());
      create table public.audit_logs(id bigint generated always as identity primary key,actor_type text,
        action text,entity_type text,entity_id uuid,metadata jsonb);
      create table public.admin_notifications(dedupe_key text primary key,category text,severity text,title text,
        message text,source text,entity_type text,entity_id uuid,action_tab text,action_ref_id text,is_read boolean,updated_at timestamptz);
      create function public.customer_reset_order_device(uuid,text,text,text,jsonb) returns text
        language sql as $$ select 'OK'::text $$;
      insert into public.orders values('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee','307023934','307023934','987654321','0501234567','token');
    `);
    await db.exec(await readFile(new URL('../supabase/migrations/20261217010000_order_lookup_and_shared_phone_lock.sql',import.meta.url),'utf8'));
    const id='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const first=await db.query('select public.verify_order_phone_last4($1,$2) as result',[id,'0000']);
    assert.equal(first.rows[0].result.status,'invalid');
    const second=await db.query('select public.customer_reset_order_device($1,$2,$3,$4,$5) as result',[id,'token','0001',null,{}]);
    assert.equal(second.rows[0].result,'DEVICE_RESET_OWNERSHIP');
    const third=await db.query('select public.verify_crunchyroll_vault_last4($1,$2) as result',[id,'0002']);
    assert.equal(third.rows[0].result.status,'locked');
    const correct=await db.query('select public.verify_order_phone_last4($1,$2) as result',[id,'4567']);
    assert.equal(correct.rows[0].result.status,'locked');
    const notification=await db.query('select count(*)::int as count from public.admin_notifications');
    assert.equal(notification.rows[0].count,1);
    const reference=await db.query('select reference_id,salla_order_id from public.orders where id=$1',[id]);
    assert.equal(reference.rows[0].reference_id,'307023934');
    assert.equal(reference.rows[0].salla_order_id,'987654321');
  } finally { await db.close(); }
});
