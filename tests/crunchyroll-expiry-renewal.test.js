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

const lifecycle='20261229210000_crunchyroll_inventory_lifecycle.sql';
async function fixture(t,beforeLifecycle=false) {
  const pg = new PGlite({extensions:{pgcrypto}});
  t.after(() => pg.close());
  await pg.exec('create role anon; create role authenticated; create role service_role; create schema auth; create table auth.users(id uuid primary key);');
  for (const name of (await readdir(migrations)).filter(name=>name.endsWith('.sql')).sort()) {
    if (beforeLifecycle && name===lifecycle)break;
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
  await pg.query("update orders set renewal_scope='both' where id=$1",[id(22)]);
  const {rows:[renewal]}=await pg.query('select public.allocate_best_slot($1) as value',[id(22)]);
  assert.equal(renewal.value.isRenewal,true);
  const {rows:[seat]}=await pg.query('select order_id,profile_number from account_assignments where email_account_id=$1 and released_at is null',[id(2)]);
  assert.equal(seat.order_id,id(22)); assert.equal(seat.profile_number,1);
  const {rows:[old]}=await pg.query('select tracking_token from orders where id=$1',[id(21)]);
  assert.equal(old.tracking_token,null);
  await pg.exec(`insert into salla_product_mappings(salla_product_id,product_title,service_type,portal_type,portal_url,renewal_scope,duration_days)
    values('301947820','رابط دفع كرانشي','crunchyroll','crunchyroll','https://anime.advpro.app','shared',30)`);
  const paid=(await pg.query(`select loyalty_ingest_salla_order('renew-shared','fixture','Fixture','r-23','23','c','Test',
    '+966500000001','رابط دفع كرانشي','crunchyroll',30,true,30,null,$1::jsonb) id`,[JSON.stringify([{id:'301947820',portal_product_id:'301947820',quantity:1,requested_account_mode:'shared'}])])).rows[0].id;
  const allocate=()=>pg.query('select allocate_best_slot($1) as value',[paid]);
  assert.equal((await allocate()).rows[0].value.isRenewal,true);
  await allocate();
  const final=(await pg.query(`select email_account_id,profile_number,round(extract(epoch from (customer_expires_at-now()))/86400)::int days
    from account_assignments where order_id=$1`,[paid])).rows;
  assert.deepEqual(final,[{email_account_id:id(2),profile_number:1,days:90}]);
});

test('a renewal product after 48 hours requires review instead of allocating a new account', async t => {
  const pg=await fixture(t); await account(pg,3,60);
  await order(pg,31,30,'expired',new Date(Date.now()-72*3600000).toISOString());
  await pg.query('insert into account_assignments(order_id,email_account_id,customer_expires_at,released_at,status) values($1,$2,now()-interval \'72 hours\',now()-interval \'60 hours\',\'expired\')',[id(31),id(3)]);
  await order(pg,32,90);
  await pg.query("update orders set renewal_scope='shared' where id=$1",[id(32)]);
  const {rows:[result]}=await pg.query('select public.allocate_best_slot($1) as value',[id(32)]);
  assert.equal(result.value.renewalReview,true); assert.equal(result.value.awaitingRestock,false);
  const {rows:[waiting]}=await pg.query('select status from orders where id=$1',[id(32)]);
  assert.equal(waiting.status,'received');
});

test('rotation changes the master password and only inactive expired PINs', async t => {
  const pg=await fixture(t); await account(pg,4);
  await order(pg,41,30,'delivered',new Date(Date.now()+30*86400000).toISOString());
  await order(pg,42,30,'expired',new Date(Date.now()-50*3600000).toISOString());
  await pg.query('insert into account_assignments(order_id,email_account_id,customer_expires_at) values($1,$2,now()+interval \'30 days\')',[id(41),id(4)]);
  await pg.query('insert into account_assignments(order_id,email_account_id,customer_expires_at,status) values($1,$2,now()-interval \'50 hours\',\'expired\')',[id(42),id(4)]);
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
  await pg.query("update orders set renewal_scope='both' where id=$1",[id(52)]);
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
  await pg.query("update email_accounts set subscription_expires_at=now()+interval '10 days' where id=$1",[id(10)]);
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

test('an expired parent waits for renewal before the next allocation', async t => {
  const pg=await fixture(t);
  await account(pg,12,-10);
  const annual="select subscription_expires_at=created_at+interval '1 year' as ok from email_accounts where id=$1";
  assert.equal((await pg.query(annual,[id(12)])).rows[0].ok,true);
  await pg.query("update email_accounts set subscription_expires_at=now()-interval '1 hour' where id=$1",[id(12)]);
  await order(pg,121,30);
  const claim=async()=> (await pg.query('select claim_order_inventory_seat(o) as value from orders o where id=$1',[id(121)])).rows[0].value;
  assert.equal(await claim(),null);
  await pg.query("update email_accounts set subscription_expires_at=now()+interval '1 year' where id=$1",[id(12)]);
  assert.equal(await claim(),id(12));
});

test('migration heals paid active orders whose only parent has a past recorded term', async t => {
  const pg=await fixture(t,true);
  await account(pg,13,-10);
  await order(pg,131,30,'active',new Date(Date.now()+30*86400000).toISOString());
  const migration=await readFile(new URL('20261218200000_crunchyroll_renewable_parent_unbounded.sql',migrations),'utf8');
  await pg.exec(migration);
  const {rows:[seat]}=await pg.query('select email_account_id from account_assignments where order_id=$1',[id(131)]);
  assert.equal(seat.email_account_id,id(13));
});

test('a private purchase waits for exclusive inventory and cannot consume a shared profile', async t => {
  const pg=await fixture(t);
  await account(pg,71);
  const purchase = async mode => (await pg.query(`select loyalty_ingest_salla_order(
    'e-721','fixture','Fixture','s-721','721','c-721','Fixture','+966500000721','Crunchyroll','crunchyroll',
    30,true,30,null,$1::jsonb) as id`,[JSON.stringify([{id:'p-721',quantity:1,requested_account_mode:mode}])])).rows[0].id;
  const purchased=await purchase('private');
  assert.ok(purchased);
  await purchase('shared');
  const allocate=async orderId=>(await pg.query('select allocate_best_slot($1) as result',[orderId])).rows[0].result;
  assert.equal((await allocate(purchased)).awaitingRestock,true);
  const activate=async (n,orderId,accountId)=>(await pg.query(
    'select admin_activate_order_with_account($1,$2,$3) as result',[String(n),orderId,accountId])).rows[0].result;
  assert.equal((await activate(721,purchased,id(71))).code,'ACCOUNT_MODE_MISMATCH');
  await assert.rejects(pg.query('insert into account_assignments(order_id,email_account_id) values($1,$2)',[purchased,id(71)]),/ACCOUNT_MODE_MISMATCH/);
  await account(pg,72);
  await pg.query("update email_accounts set account_mode='private' where id=$1",[id(72)]);
  await allocate(purchased);
  const actual=await pg.query('select email_account_id from account_assignments where order_id=$1 and released_at is null',[purchased]);
  assert.equal(actual.rows[0]?.email_account_id,id(72));
  await assert.rejects(pg.query("update email_accounts set account_mode='shared' where id=$1",[id(72)]),/ACCOUNT_OCCUPIED/);
  await order(pg,722);
  assert.equal((await activate(722,id(722),id(72))).code,'ACCOUNT_MODE_MISMATCH');
  assert.equal((await allocate(id(722))).email_account_id,id(71));
  await order(pg,723);
  await pg.query("update orders set tier_type='private_account',requested_account_mode='private' where id=$1",[id(723)]);
  assert.equal((await allocate(id(723))).awaitingRestock,true);
  await assert.rejects(pg.query('insert into account_assignments(order_id,email_account_id) values($1,$2)',[id(723),id(72)]),/ACCOUNT_OCCUPIED/);
});

test('48-hour hold survives reconciliation, retains the seat and prevents an early or repeated reset',async t=>{
  const pg=await fixture(t);
  await account(pg,81);
  await order(pg,811,30,'expired',new Date(Date.now()-47*3600000).toISOString());
  await pg.query("insert into account_assignments(order_id,email_account_id,customer_expires_at,status) values($1,$2,now()-interval '47 hours','expired')",[id(811),id(81)]);
  const reset=async (confirmed=true)=>(await pg.query("select reset_crunchyroll_seats($1,'admin',$2) result",[id(81),confirmed])).rows[0].result.code;
  await pg.exec('select reconcile_account_assignments()');
  assert.equal(await reset(),'RENEWAL_HOLD');
  const hold=(await pg.query('select crunchyroll_reserved_seat($1) result',[id(811)])).rows[0].result;
  assert.ok(Date.parse(hold.reserved_until)>Date.now());
  await order(pg,812);
  await pg.query("update orders set renewal_scope='both' where id=$1",[id(812)]);
  await pg.query("update orders set customer_phone='0500000001' where id=$1",[id(812)]);
  const renewal=(await pg.query('select allocate_best_slot($1) result',[id(812)])).rows[0].result;
  assert.equal(renewal.isRenewal,true);
  assert.equal(renewal.profile_number,1);
  assert.equal(await reset(),'ACTIVE_SEATS');
  await pg.query("update orders set expires_at=now()-interval '49 hours',status='expired' where id=$1",[id(812)]);
  await pg.exec('select reconcile_account_assignments()');
  assert.equal(await reset(false),'CONFIRM_REQUIRED');
  assert.equal(await reset(),'OK');
  assert.equal(await reset(),'EMPTY');
  await order(pg,813);
  const fresh=(await pg.query('select allocate_best_slot($1) result',[id(813)])).rows[0].result;
  assert.equal(fresh.email_account_id,id(81));
  assert.equal(fresh.isRenewal,false);
});

test('only a paid renewal SKU can extend an existing private account and repeated notifications do not extend twice', async t=>{
  const pg=await fixture(t);
  await account(pg,91);await account(pg,92);
  await pg.query("update email_accounts set account_mode='private' where id=$1",[id(91)]);
  await order(pg,911,30,'delivered',new Date(Date.now()+10*86400000).toISOString());
  await pg.query("update orders set requested_account_mode='private',tier_type='private_account' where id=$1",[id(911)]);
  await pg.query("insert into account_assignments(order_id,email_account_id,customer_expires_at) values($1,$2,now()+interval '10 days')",[id(911),id(91)]);
  await order(pg,912);
  await pg.query("update orders set requested_account_mode='private',tier_type='private_account' where id=$1",[id(912)]);
  const allocate=async key=>(await pg.query('select allocate_best_slot($1) result',[key])).rows[0].result;
  assert.equal((await allocate(id(912))).awaitingRestock,true);
  await pg.exec(`insert into salla_product_mappings(salla_product_id,product_title,service_type,portal_type,portal_url,renewal_scope,duration_days)
    values('renew','تجديد','crunchyroll','crunchyroll','https://anime.advpro.app','both',30)`);
  const renewal=(await pg.query(`select loyalty_ingest_salla_order('renew-event','fixture','Fixture','r-913','913','c','Test',
    '+966500000001','تجديد','crunchyroll',30,true,30,null,$1::jsonb) id`,[JSON.stringify([{id:'renew',portal_product_id:'renew',quantity:1,requested_account_mode:'shared'}])])).rows[0].id;
  const outcome=await allocate(renewal);
  assert.equal(outcome.isRenewal,true,JSON.stringify(outcome));
  await allocate(renewal);
  const seat=(await pg.query(`select email_account_id,requested_account_mode,round(extract(epoch from (expires_at-now()))/86400)::int days
    from account_assignments join orders on order_id=orders.id where order_id=$1`,[renewal])).rows[0];
  assert.deepEqual(seat,{email_account_id:id(91),requested_account_mode:'private',days:40});
  await order(pg,914);
  await pg.query("update orders set renewal_scope='shared' where id=$1",[id(914)]);
  assert.equal((await allocate(id(914))).renewalReview,true);
  assert.equal((await pg.query('select count(*)::int n from account_assignments where order_id=$1',[id(914)])).rows[0].n,0);
});

test('single-seat reset isolates an expired profile while the renewed subscriber stays active',async t=>{
  const pg=await fixture(t);await account(pg,95);await account(pg,96);
  await pg.query("update email_accounts set account_mode='private' where id=$1",[id(96)]);
  const reset=async (accountId,orderId=null)=>(await pg.query("select reset_crunchyroll_seats($1,'admin',true,$2) result",[id(accountId),orderId?id(orderId):null])).rows[0].result.code;
  assert.equal(await reset(96),'INVALID_ACCOUNT');
  for(const [n,hours] of [[951,-72],[952,50],[953,25]]){
    await order(pg,n,30,hours>0?'expired':'delivered',new Date(Date.now()-hours*3600000).toISOString());
    await pg.query("insert into account_assignments(order_id,email_account_id,customer_expires_at,status) select id,$2,expires_at,case when expires_at<=now() then 'expired' else 'active' end from orders where id=$1",[id(n),id(95)]);
  }
  await pg.query('update orders set is_profile_renewal=true where id=$1',[id(951)]);
  assert.equal(await reset(95),'ACTIVE_SEATS');
  assert.equal(await reset(95,951),'ACTIVE_SEATS');
  assert.equal(await reset(95,953),'RENEWAL_HOLD');
  const profiles=await pg.query('select profile_number from account_assignments where email_account_id=$1 order by order_id',[id(95)]);
  assert.deepEqual(profiles.rows.map(r=>r.profile_number),[1,2,3]);
  assert.equal(await reset(95,952),'OK');
  assert.equal(await reset(95,952),'EMPTY');
  const live=await pg.query('select order_id from account_assignments where email_account_id=$1 and released_at is null order by order_id',[id(95)]);
  assert.deepEqual(live.rows.map(r=>r.order_id),[id(951),id(953)]);
});

test('inventory lifecycle backfills archives and releases cancellations without disturbing live profiles',async t=>{
  const pg=await fixture(t,true);
  const migration=await readFile(new URL(lifecycle,migrations),'utf8');
  await account(pg,881,30);
  const end=new Date(Date.now()+20*86400000).toISOString();
  for(const n of [882,883,884,885]){
    await order(pg,n,30,'delivered',end);
    await pg.query("insert into account_assignments(order_id,email_account_id,customer_expires_at) values($1,$2,$3)",[id(n),id(881),end]);
  }
  const archive=async n=>pg.query("select admin_order_archive($1,'archive','test')",[id(n)]);
  const held=async()=> (await pg.query("select order_id from account_assignments where email_account_id=$1 and released_at is null order by order_id",[id(881)])).rows.map(x=>x.order_id);
  await archive(882);
  await pg.query("update orders set payment_status='refunded' where id=$1",[id(883)]);
  await pg.exec(migration);
  assert.deepEqual(await held(),[id(884),id(885)]);
  const parent=async()=> (await pg.query("select subscription_expires_at=created_at+interval '1 year' as annual from email_accounts where id=$1",[id(881)])).rows[0];
  assert.ok((await parent()).annual);
  await archive(884);
  assert.deepEqual(await held(),[id(885)]);
  const archived=(await pg.query("select payment_status,archived_at from orders where id=$1",[id(884)])).rows[0];
  assert.ok(archived.archived_at);
  assert.equal(archived.payment_status,'paid');
  await assert.rejects(pg.query("update account_assignments set released_at=null where order_id=$1",[id(884)]),/INACTIVE_ORDER/);
  await pg.query("update email_accounts set subscription_expires_at=now()+interval '5 days' where id=$1",[id(881)]);
  await pg.exec(migration);
  assert.equal((await parent()).annual,false);
  assert.deepEqual(await held(),[id(885)]);
  await pg.query("update orders set status='cancelled' where id=$1",[id(885)]);
  assert.deepEqual(await held(),[]);
  await order(pg,886);
  assert.equal((await pg.query("select claim_order_inventory_seat(o) result from orders o where id=$1",[id(886)])).rows[0].result,id(881));
  assert.deepEqual(await held(),[id(886)]);
  const insert="insert into admin_numbered_accounts(owner_email,lookup_key,email_enc,password_enc,imap_enc,apple_email_enc,apple_password_enc) values('test@example.org','k','{}','{}','{}',$1,$2) returning has_apple";
  await assert.rejects(pg.query(insert,[null,null]),/APPLE_ACTIVATION_REQUIRED/);
  const payload=JSON.stringify(encryptPassword('test-fixture'));
  assert.ok((await pg.query(insert,[payload,payload])).rows[0].has_apple);
});

test('logout approval targets one seat, requires a separate confirmation and never duplicates or replaces the first code',async t=>{
  const pg=await fixture(t);
  await account(pg,300);
  const run=async(sql,args=[])=>(await pg.query(sql,args)).rows[0];
  const review=async(n,action,seat=null)=> (await run("select review_seat_logout($1,$2,'owner','test reason',$3,$4) as result",[id(n+100),action,id(n),seat])).result;
  await account(pg,310);
  await pg.query("update email_accounts set account_mode='private' where id=$1",[id(310)]);
  for(const n of [301,302,303,304,311]){
    await order(pg,n,30,'delivered',new Date(Date.now()+86400000*24).toISOString());
    if(n===311)await pg.query("update orders set requested_account_mode='private',tier_type='private_account' where id=$1",[id(n)]);
    await pg.query("update orders set device_bind_token_hash=repeat('b',64),empty_window_retries=2 where id=$1",[id(n)]);
    await pg.query("insert into account_assignments(order_id,email_account_id,customer_expires_at) values($1,$2,now()+interval '24 days')",[id(n),id(n===311?310:300)]);
    if(n!==301)await pg.query("update orders set primary_login_used=true,otp_confirmed_at=now(),bound_stream_device_type='android',verified_device_fingerprint=device_bind_token_hash,verified_device_os_family='android' where id=$1",[id(n)]);
    const ticket=await run(`insert into compensation_requests(id,order_id,reason,evidence_image_url,evidence_image_hash,evidence_nonce)
      values($1,$2,'signed_out','data:image/png;base64,AAAA',$3,$4)
      returning ticket_category,reset_status,proof_image_mime,old_email_account_id,evidence_nonce`,[id(n+100),id(n),String(n).padStart(64,'0'),'nonce'+n]);
    assert.equal(ticket.ticket_category,'otp_device_reset');
    assert.equal(ticket.proof_image_mime,'image/png');
    assert.equal(ticket.evidence_nonce,'nonce'+n);
    assert.equal(ticket.old_email_account_id,id(n===311?310:300));
  }
  const seat=async n=>(await run('select id from account_assignments where order_id=$1',[id(n)])).id;
  const entry=n=>run('select login_grant_until,empty_window_retries from orders where id=$1',[id(n)]);
  const reject=async n=>(await run("select reject_logout_and_suspend_order($1,$2,'owner','سبب الرفض') as result",[id(403),id(n)])).result;
  assert.equal((await reject(302)).status,'invalid');
  assert.equal((await reject(303)).blocked,true);
  assert.equal((await reject(303)).status,'not_pending');
  assert.equal((await run('select status from orders where id=$1',[id(303)])).status,'suspended');
  assert.equal((await run('select status from orders where id=$1',[id(302)])).status,'delivered');
  assert.equal((await run('select decision_reason from compensation_requests where id=$1 and order_blocked_at is not null',[id(403)])).decision_reason,'سبب الرفض');
  assert.notEqual((await review(303,'approve')).status,'approved_ready');
  for(const n of [301,302,304,311]){
    const active=await seat(n);
    assert.notEqual((await review(n,'confirm',active)).status,'ok');
    const approved=await review(n,'approve');
    assert.equal(approved.status,'approved_ready');
    assert.equal(approved.assignmentId,active);
    assert.deepEqual(await entry(n),{login_grant_until:null,empty_window_retries:2});
    assert.notEqual((await review(n,'confirm',await seat(303))).status,'ok');
    await pg.query("update orders set device_bind_token_hash=repeat('d',64) where id=$1",[id(n)]);
    assert.notEqual((await review(n,'confirm',active)).status,'ok');
    await pg.query("update orders set device_bind_token_hash=repeat('b',64) where id=$1",[id(n)]);
    assert.deepEqual(await review(n,'confirm',active),{status:'ok',initial:n===301});
    assert.notEqual((await review(n,'confirm',active)).status,'ok');
    assert.equal(!!(await entry(n)).login_grant_until,n!==301);
    assert.equal((await entry(n)).empty_window_retries,0);
    if(n===311||n===304){
      const parent=id(n===311?310:300);
      const request=async(order,binding)=> (await run("select otp_gate('request',$1,$2,$3::jsonb) result",
        [parent,id(order),JSON.stringify({binding,session_proof_hash:'f'.repeat(64)})])).result;
      assert.notEqual((await request(n,'different-device')).status,'waiting');
      assert.notEqual((await request(303,'b'.repeat(64))).status,'waiting');
      assert.ok((await entry(n)).login_grant_until);
      const {allow_browser_login}=await run("select allow_browser_login from otp_policy where account_mode=$1",[n===311?'private':'shared']);
      const binding='b'.repeat(64);
      const consent={binding,device_binding_hash:binding,allow_browser_login,consent_type:'vault',consent_version:5,
        consent_text_hash:'c'.repeat(64),session_proof_hash:'f'.repeat(64),observed_family:'android',country:'SA'};
      const gate=async(action,data={})=>(await run('select otp_gate($1,$2,$3,$4::jsonb) result',[action,parent,id(n),JSON.stringify({...consent,...data})])).result;
      assert.equal((await gate('consent')).status,'ok');
      assert.equal((await gate('poll')).status,'ready_primary');
      const opened=await gate('request');
      assert.equal(opened.status,'waiting');
      assert.equal((await entry(n)).login_grant_until,null);
      assert.equal((await gate('request')).window_started_at,opened.window_started_at);
      await pg.query("update otp_sessions set expires_at=clock_timestamp()-interval '1 second' where order_id=$1",[id(n)]);
      assert.notEqual((await gate('request',{reset_confirmed:true})).status,'waiting');
      assert.notEqual((await review(n,'confirm',active)).status,'ok');
    }
    assert.equal((await entry(n)).empty_window_retries,n===304||n===311?1:0);
    assert.equal(await seat(n),active);
  }
  assert.deepEqual(await entry(303),{login_grant_until:null,empty_window_retries:2});
});
