import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { isSubscriptionExpired, sendSubscriptionExpired } from '../lib/subscription-expiry.js';
import { createCrunchyrollProfiles } from '../lib/crunchyroll-seat.js';
import { decryptPassword, encryptPassword } from '../lib/account-credentials.js';

process.env.CREDENTIALS_ENCRYPTION_KEY ||= 'test-crunchyroll-expiry-renewal-key';

const migrations = new URL('../supabase/migrations/', import.meta.url);
const id = suffix => `00000000-0000-4000-8000-${String(suffix).padStart(12,'0')}`;

test('renewal card and admin rotation alert are wired to the expiry response', async () => {
  const [portal, card, admin] = await Promise.all([
    readFile(new URL('../ui/crunchyroll-portal.html',import.meta.url),'utf8'),
    readFile(new URL('../lib/subscription-renewal-client.js',import.meta.url),'utf8'),
    readFile(new URL('../ui/admin-dashboard.html',import.meta.url),'utf8'),
  ]);
  assert.match(portal,/crunchyExpiryExplanation/);
  assert.match(portal,/data\.explanation\?\.message/);
  assert.match(card,/max-height:100dvh/);
  assert.match(admin,/مقعد منتهٍ — يُنصح بتحديث كلمة المرور\/PIN/);
  assert.match(admin,/rotate_crunchyroll_master/);
});

async function fixture(t) {
  const pg = new PGlite({extensions:{pgcrypto}});
  t.after(() => pg.close());
  await pg.exec('create role anon; create role authenticated; create role service_role; create schema auth; create table auth.users(id uuid primary key);');
  for (const name of (await readdir(migrations)).filter(name=>name.endsWith('.sql')).sort()) {
    if (name==='20261203030000_admin_pgcrypto_search_path.sql') await pg.exec('create schema extensions; alter extension pgcrypto set schema extensions;');
    await pg.exec(await readFile(new URL(name,migrations),'utf8'));
  }
  await pg.exec("insert into stores(salla_merchant_id,name) values('fixture','Fixture')");
  return pg;
}

async function account(pg, number, days=150) {
  await pg.query(`insert into email_accounts(id,store_id,mailbox_alias,service_type,account_mode,
    credential_scope,encrypted_connection,crunchyroll_profiles,subscription_expires_at)
    select $1,id,$2,'crunchyroll','shared','crunchyroll_native','{}',$4::jsonb,now()+make_interval(days=>$3) from stores`,
  [id(number),`seat${number}@example.com`,days,JSON.stringify(createCrunchyrollProfiles())]);
}

async function order(pg, number, days=30, status='received', expires=null) {
  await pg.query(`insert into orders(id,store_id,salla_order_id,order_number,service_type,portal_type,tier_type,
    requested_account_mode,customer_phone,payment_status,status,access_token_hash,access_token_expires_at,
    duration_days,expires_at,referral_code)
    select $1,id,$2,$2,'crunchyroll','crunchyroll','shared_profile','shared',$3,'paid',$4,
      'hash',now()+interval '1 day',$5,$6,lpad($2,12,'0') from stores`,
  [id(number),String(number),'+966500000001',status,days,expires]);
}

test('expiry blocks credentials at the boundary and flags the master account', async t => {
  const pg=await fixture(t); await account(pg,1); await order(pg,11,30,'delivered',new Date(Date.now()-1000).toISOString());
  await pg.query('insert into account_assignments(order_id,email_account_id,customer_expires_at) values($1,$2,now()-interval \'1 second\')',[id(11),id(1)]);
  const {rows:[seat]}=await pg.query('select status,customer_expires_at from account_assignments where order_id=$1',[id(11)]);
  assert.equal(isSubscriptionExpired({status:'delivered',expires_at:new Date(Date.now()+86400000).toISOString(),account_assignments:[seat]}),true);
  await pg.query('select public.mark_expired_crunchyroll_seat($1)',[id(11)]);
  const {rows:[flag]}=await pg.query('select needs_rotation from email_accounts where id=$1',[id(1)]);
  assert.equal(flag.needs_rotation,true);
  const response={status(code){this.statusCode=code;return this},setHeader(){return this},json(value){this.body=value;return this}};
  await sendSubscriptionExpired(response,{id:id(11),order_number:'11',service_type:'crunchyroll',expires_at:new Date(Date.now()-1000).toISOString()},async path=>({ok:true,json:async()=>path.startsWith('rpc/')?null:[]}));
  assert.equal(response.statusCode,410); assert.equal(response.body.status,'subscription_expired');
  assert.equal(response.body.explanation.message.includes('محجوبة'),true);
  assert.equal(JSON.stringify(response.body).includes('password'),false);
});

test('paid renewal retains profile and extends an active seat', async t => {
  const pg=await fixture(t); await account(pg,2); await order(pg,21,30,'delivered',new Date(Date.now()+30*86400000).toISOString());
  await pg.query('insert into account_assignments(order_id,email_account_id,customer_expires_at) values($1,$2,now()+interval \'30 days\')',[id(21),id(2)]);
  await order(pg,22);
  const {rows:[renewal]}=await pg.query('select public.allocate_best_slot($1) as value',[id(22)]);
  assert.equal(renewal.value.isRenewal,true);
  const {rows:[seat]}=await pg.query('select order_id,profile_number from account_assignments where email_account_id=$1 and released_at is null',[id(2)]);
  assert.equal(seat.order_id,id(22)); assert.equal(seat.profile_number,1);
  const {rows:[old]}=await pg.query('select tracking_token from orders where id=$1',[id(21)]);
  assert.equal(old.tracking_token,null);
});

test('renewal after 48 hours uses normal allocation and unavailable stock waits safely', async t => {
  const pg=await fixture(t); await account(pg,3,60);
  await order(pg,31,30,'expired',new Date(Date.now()-72*3600000).toISOString());
  await pg.query('insert into account_assignments(order_id,email_account_id,customer_expires_at,released_at,status) values($1,$2,now()-interval \'72 hours\',now()-interval \'60 hours\',\'expired\')',[id(31),id(3)]);
  await order(pg,32,90);
  const {rows:[result]}=await pg.query('select public.allocate_best_slot($1) as value',[id(32)]);
  assert.equal(result.value.isRenewal,false); assert.equal(result.value.awaitingRestock,true);
  const {rows:[waiting]}=await pg.query('select status from orders where id=$1',[id(32)]);
  assert.equal(waiting.status,'awaiting_restock');
});

test('rotation changes the master password and only inactive expired PINs', async t => {
  const pg=await fixture(t); await account(pg,4);
  await order(pg,41,30,'delivered',new Date(Date.now()+30*86400000).toISOString());
  await order(pg,42,30,'expired',new Date(Date.now()-1000).toISOString());
  await pg.query('insert into account_assignments(order_id,email_account_id,customer_expires_at) values($1,$2,now()+interval \'30 days\')',[id(41),id(4)]);
  await pg.query('insert into account_assignments(order_id,email_account_id,customer_expires_at,status) values($1,$2,now()-interval \'1 second\',\'expired\')',[id(42),id(4)]);
  await pg.query('update email_accounts set needs_rotation=true where id=$1',[id(4)]);
  const {rows:[before]}=await pg.query('select crunchyroll_profiles from email_accounts where id=$1',[id(4)]);
  const freshPins=createCrunchyrollProfiles().map(profile=>profile.pin);
  const {rows:[rotation]}=await pg.query('select public.rotate_crunchyroll_master_credentials($1,$2::jsonb,$3::jsonb,$4) as value',
    [id(4),JSON.stringify(encryptPassword('new-password-123')),JSON.stringify(freshPins),'admin@example.com']);
  assert.equal(rotation.value.code,'OK'); assert.equal(rotation.value.expiredPinsRotated,1);
  const {rows:[after]}=await pg.query('select needs_rotation,last_rotated_at,crunchyroll_profiles,encrypted_connection from email_accounts where id=$1',[id(4)]);
  assert.equal(after.needs_rotation,false); assert.ok(after.last_rotated_at);
  assert.deepEqual(after.crunchyroll_profiles[0],before.crunchyroll_profiles[0]);
  assert.notDeepEqual(after.crunchyroll_profiles[1],before.crunchyroll_profiles[1]);
  assert.equal(decryptPassword(after.encrypted_connection.password),'new-password-123');
  const {rows:[audit]}=await pg.query("select action from audit_logs where entity_id=$1 and action='master_credentials_rotated'",[id(4)]);
  assert.equal(audit.action,'master_credentials_rotated');
});

test('expired seat within 48 hours reactivates with the same profile', async t => {
  const pg=await fixture(t); await account(pg,5); await order(pg,51,30,'expired',new Date(Date.now()-3600000).toISOString());
  await order(pg,53,30,'delivered',new Date(Date.now()+86400000).toISOString());
  await pg.query("update orders set customer_phone='+966500000099' where id=$1",[id(53)]);
  await pg.query('insert into account_assignments(order_id,email_account_id,customer_expires_at) values($1,$2,now()+interval \'1 day\')',[id(53),id(5)]);
  await pg.query('insert into account_assignments(order_id,email_account_id,customer_expires_at,status) values($1,$2,now()-interval \'1 hour\',\'expired\')',[id(51),id(5)]);
  await pg.query('update account_assignments set released_at=now()-interval \'1 hour\' where order_id=$1',[id(51)]);
  await pg.query('update account_assignments set released_at=now() where order_id=$1',[id(53)]);
  const {rows:[previous]}=await pg.query('select profile_number from account_assignments where order_id=$1',[id(51)]);
  assert.ok([1,2].includes(previous.profile_number));
  await order(pg,52);
  const {rows:[renewal]}=await pg.query('select public.allocate_best_slot($1) as value',[id(52)]);
  assert.equal(renewal.value.isRenewal,true);
  assert.equal(renewal.value.profile_number,previous.profile_number);
  const {rows:[seat]}=await pg.query('select profile_number,status from account_assignments where order_id=$1',[id(52)]);
  assert.equal(seat.profile_number,previous.profile_number); assert.equal(seat.status,'active');
});

test('allocation fills an open account before another and restock serves the oldest order', async t => {
  const pg=await fixture(t); await account(pg,6,150); await account(pg,7,120);
  await order(pg,61,30,'delivered',new Date(Date.now()+30*86400000).toISOString());
  await pg.query("update orders set customer_phone='+966500000099' where id=$1",[id(61)]);
  await pg.query('insert into account_assignments(order_id,email_account_id,customer_expires_at) values($1,$2,now()+interval \'30 days\')',[id(61),id(6)]);
  await order(pg,62);
  const {rows:[packed]}=await pg.query('select public.allocate_best_slot($1) as value',[id(62)]);
  assert.equal(packed.value.email_account_id,id(6));
  await pg.query('update email_accounts set is_active=false where id=$1',[id(6)]);
  await pg.query('update email_accounts set is_active=false where id=$1',[id(7)]);
  await order(pg,63,365); await order(pg,64,365);
  await pg.query("update orders set customer_phone='+966500000063' where id=$1",[id(63)]);
  await pg.query("update orders set customer_phone='+966500000064' where id=$1",[id(64)]);
  await pg.query('select public.allocate_best_slot($1)',[id(63)]);
  await pg.query('select public.allocate_best_slot($1)',[id(64)]);
  const {rows:waiting}=await pg.query("select id from orders where status::text='awaiting_restock' order by created_at,id");
  assert.deepEqual(waiting.map(row=>row.id),[id(63),id(64)]);
  await account(pg,8,500);
  const {rows:assigned}=await pg.query("select id from orders where id in ($1,$2) and status::text='delivered' order by created_at,id",[id(63),id(64)]);
  assert.deepEqual(assigned.map(row=>row.id),[id(63),id(64)]);
});

test('legacy paid Crunchyroll order receives an available parent account without restarting its term', async t => {
  const pg=await fixture(t);
  await account(pg,9,150);
  const expires=new Date(Date.now()+30*86400000).toISOString();
  await order(pg,91,30,'active',expires);
  const {rows:[before]}=await pg.query('select starts_at,expires_at from orders where id=$1',[id(91)]);
  const {rows:[allocation]}=await pg.query('select public.allocate_best_slot($1) as value',[id(91)]);
  assert.equal(allocation.value.assigned,true);
  assert.equal(allocation.value.email_account_id,id(9));
  const {rows:[after]}=await pg.query('select starts_at,expires_at,status from orders where id=$1',[id(91)]);
  assert.deepEqual(after,{...before,status:'active'});
  const {rows:[seat]}=await pg.query('select email_account_id,customer_expires_at,status from account_assignments where order_id=$1',[id(91)]);
  assert.equal(seat.email_account_id,id(9));
  assert.equal(seat.status,'active');
  assert.ok(new Date(seat.customer_expires_at)>new Date());
  const {rows:[repeat]}=await pg.query('select public.allocate_best_slot($1) as value',[id(91)]);
  assert.equal(repeat.value.assigned,false);
  assert.equal(repeat.value.email_account_id,id(9));
});

test('a shorter active parent term can fulfill a longer customer term and flags renewal', async t => {
  const pg=await fixture(t);
  await account(pg,10,10);
  await order(pg,101,30);
  const {rows:[result]}=await pg.query('select public.allocate_best_slot($1) as value',[id(101)]);
  assert.equal(result.value.assigned,true);
  assert.equal(result.value.email_account_id,id(10));
  const {rows:[seat]}=await pg.query('select customer_expires_at from account_assignments where order_id=$1',[id(101)]);
  const {rows:[parent]}=await pg.query('select subscription_expires_at from email_accounts where id=$1',[id(10)]);
  assert.ok(new Date(seat.customer_expires_at)>new Date(parent.subscription_expires_at));
  const {rows:alerts}=await pg.query("select entity_id from admin_notifications where source='crunchyroll_allocation'");
  assert.equal(alerts.length,1);
  assert.equal(alerts[0].entity_id,id(10));
});

test('a renewable parent with a past recorded term still assigns a fresh customer term', async t => {
  const pg=await fixture(t);
  await account(pg,12,-10);
  await order(pg,121,30);
  const {rows:[result]}=await pg.query('select public.allocate_best_slot($1) as value',[id(121)]);
  assert.equal(result.value.assigned,true);
  assert.equal(result.value.email_account_id,id(12));
  const {rows:[seat]}=await pg.query('select customer_expires_at from account_assignments where order_id=$1',[id(121)]);
  assert.ok(new Date(seat.customer_expires_at).getTime()>Date.now()+29*86400000);
  const {rows:alerts}=await pg.query("select entity_id from admin_notifications where source='crunchyroll_allocation'");
  assert.equal(alerts.length,1);
  assert.equal(alerts[0].entity_id,id(12));
});

test('migration heals paid active orders whose only parent has a past recorded term', async t => {
  const pg=await fixture(t);
  await account(pg,13,-10);
  await order(pg,131,30,'active',new Date(Date.now()+30*86400000).toISOString());
  const migration=await readFile(new URL('20261218200000_crunchyroll_renewable_parent_unbounded.sql',migrations),'utf8');
  await pg.exec(migration);
  const {rows:[seat]}=await pg.query('select email_account_id from account_assignments where order_id=$1',[id(131)]);
  assert.equal(seat.email_account_id,id(13));
});
