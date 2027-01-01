import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import test from 'node:test';
import assert from 'node:assert/strict';

test('shared inventory pins the parent to one product and never guesses between products',async t=>{
  const pg=new PGlite();
  t.after(()=>pg.close());
  const migration=await readFile(new URL('../supabase/migrations/20261229200000_crunchyroll_shared_inventory_link.sql',import.meta.url),'utf8');
  await pg.exec(`
    create role anon; create role authenticated; create role service_role;
    create table stores (id uuid primary key, salla_merchant_id text);
    create table orders (id uuid primary key,store_id uuid,salla_order_id text,service_type text,
      requested_account_mode text,payment_status text,tier_type text,archived_at timestamptz,
      is_profile_renewal boolean,renewal_scope text);
    create table email_accounts(id uuid primary key,store_id uuid,service_type text,account_mode text,max_slots integer);
    create table salla_order_portal_items(order_id uuid,portal_type text,salla_product_id text);
    create table salla_product_mappings(salla_product_id text,service_type text,portal_type text,tier_type text,renewal_scope text);
    insert into stores values
      ('00000000-0000-4000-8000-000000000001','123'),
      ('00000000-0000-4000-8000-000000000002','manual-admin-store'),
      ('00000000-0000-4000-8000-000000000003','987');
  `);
  const end=migration.indexOf('create or replace function public.guard_inventory_mode');
  assert.ok(end>0);
  await pg.exec(migration.slice(0,end)+'commit;');
  await pg.exec(`
    insert into crunchyroll_shared_inventory_links(order_store_id,inventory_store_id)
      select m.id,s.id from stores m cross join stores s
        where m.salla_merchant_id='123' and s.salla_merchant_id='manual-admin-store';
    insert into salla_product_mappings values ('A','crunchyroll','crunchyroll','shared_profile',null),
      ('R','crunchyroll','crunchyroll','shared_profile','shared'), ('P','crunchyroll','crunchyroll','private_account',null);
    insert into email_accounts select gen_random_uuid(),id,'crunchyroll','shared',4 from stores;
    insert into email_accounts select gen_random_uuid(),id,'crunchyroll','private',1 from stores;
    insert into orders select gen_random_uuid(),id,'1000','crunchyroll','shared','paid','shared_profile',null,false,null
      from stores where salla_merchant_id='123';
    insert into salla_order_portal_items select id,'crunchyroll','A' from orders;
  `);
  const linked=async()=> (await pg.query('select count(*)::int n from orders o cross join email_accounts ea where linked_crunchyroll_profile(o,ea)')).rows[0].n;
  assert.equal(await linked(),1);
  await pg.exec("insert into salla_product_mappings values ('B','crunchyroll','crunchyroll','shared_profile',null);"+
    "insert into email_accounts select gen_random_uuid(),id,'crunchyroll','shared',4 from stores");
  assert.equal((await pg.query('select salla_product_id from crunchyroll_inventory_products')).rows.length,1);
  assert.equal(await linked(),1);
  for (const statement of [
    "update salla_order_portal_items set salla_product_id='B'",
    "insert into salla_order_portal_items select id,'crunchyroll','B' from orders",
    "update orders set store_id=(select id from stores where salla_merchant_id='987')",
    "update orders set requested_account_mode='private'",
    "update orders set payment_status='pending'",
    "update orders set archived_at=now()"
  ]) {
    await pg.exec('begin;'+statement);
    assert.equal(await linked(),0,statement);
    await pg.exec('rollback');
  }
});
