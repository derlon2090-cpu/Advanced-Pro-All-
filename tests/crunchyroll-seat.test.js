import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import crunchyroll from '../api/public/crunchyroll.js';
import track from '../api/public/track.js';
import { otpConsent, mailEvidence, publicOtp, detectBrowserAttempt } from '../lib/otp-gate.js';
import { classifyOtpMail, trustedSender } from '../lib/otp-mail.js';
import inboundEmail from '../api/webhooks/email.js';
import { encryptPassword } from '../lib/account-credentials.js';
import { bindingCookieName } from '../lib/device-binding.js';
import { parseCrunchyrollScreen, currentStreamCategory, seatStatus } from '../lib/crunchyroll-seat.js';

const mailSubject = 'Verify your new login';
const parse = (device, location = 'Riyadh, Saudi Arabia') =>
  parseCrunchyrollScreen(mailSubject, 'Device: ' + device + '\nLocation: ' + location);

test('provider device identifiers distinguish identical names and survive a city change without exposing the token', () => {
  const parseId = (id, city='Riyadh') => parseCrunchyrollScreen(mailSubject,
    'Device: Samsung Tizen TV\nDevice ID: '+id+'\nLocation: '+city+', Saudi Arabia');
  const first = parseId('screen-1234');
  assert.ok(first.fingerprint);
  assert.notEqual(first.fingerprint, parseId('screen-5678').fingerprint);
  assert.equal(first.fingerprint, parseId('screen-1234','Jeddah').fingerprint);
  assert.ok(!JSON.stringify(first).includes('screen-1234'));
  const seat = seatStatus({id:'order',bound_stream_device_fingerprint:first.fingerprint});
  assert.match(seat.deviceId,/^[A-F0-9]{16}$/);
  assert.ok(!JSON.stringify(seat).includes(first.fingerprint));
});

test('uses labeled device and location fields, normalizes them and rejects incomplete identity', () => {
  const samsung = parse('Samsung Tizen TV');
  assert.equal(samsung.category, 'tv');
  assert.equal(samsung.countryCode, 'SA');
  assert.equal(parse('Samsung Tizen TV','Dallas, United States').countryCode, 'US');
  assert.equal(parse('Samsung Tizen TV','Paris, France').countryCode, 'FR');
  assert.equal(parse('Samsung Tizen TV','Indiana').countryCode, null);
  assert.equal(parseCrunchyrollScreen(mailSubject, 'Device: Samsung Tizen TV\nLocation: Riyadh\nCountry: SA').countryCode, 'SA');
  assert.equal(samsung.fingerprint, parse('SAMSUNG TIZEN TV', 'Riyadh Saudi Arabia').fingerprint);
  assert.notEqual(samsung.fingerprint, parse('LG WebOS TV').fingerprint);
  assert.notEqual(samsung.fingerprint, parse('Samsung Tizen TV', 'Jeddah').fingerprint);
  assert.equal(parse('Apple TV').category, 'apple');
  assert.equal(parse('Android TV').category, 'tv');
  assert.equal(parse('PlayStation 5').category, 'console');
  assert.equal(parse('Windows 11 App').category, 'windows');
  assert.equal(parse('Windows 11 App').browserBlocked, false);
  assert.ok(parse('Windows 11 App').fingerprint);
  assert.equal(parse('Windows Chrome').browserBlocked, true);
  assert.equal(parse('Windows 11 • Edge').browserBlocked,true);
  assert.equal(parse('Windows 11 • Edge').fingerprint,null);
  assert.equal(parse('Ubuntu Linux App').category, 'linux');
  assert.equal(parse('Chromebook ChromeOS App').category, 'chromeos');
  assert.equal(parse('Amazon Fire Tablet').category, 'android');
  assert.equal(currentStreamCategory('Mozilla/5.0 (X11; Linux x86_64)'), 'linux');
  assert.equal(currentStreamCategory('Mozilla/5.0 (X11; CrOS x86_64)'), 'chromeos');
  assert.equal(currentStreamCategory('Mozilla/5.0 (Linux; Android 15)'), 'android');
  assert.equal(currentStreamCategory('Mozilla/5.0 (Windows NT 10.0; Win64; x64)'), 'windows');
  assert.equal(currentStreamCategory('iPadOS 18'), 'apple');
  assert.equal(currentStreamCategory('SomeNewDevice/1.0'), 'other');
  assert.equal(parseCrunchyrollScreen(mailSubject, 'Device: Samsung Tizen TV').fingerprint, null);
  assert.equal(parseCrunchyrollScreen('New login', 'Device: Samsung Tizen TV\nLocation: Riyadh').approval, false);
});

test('OTP replaces legacy links, enforces consent, locks, strikes and atomic reveal', async context => {
  const pg = new PGlite();
  context.after(() => pg.close());
  await pg.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create table customers(id uuid primary key, name text, email text);
    create table orders(id uuid primary key, store_id uuid, customer_id uuid, order_number text, product_name text, service_type text, payment_status text,
      status text, tracking_token text, acknowledged_at timestamptz, expires_at timestamptz, cooldown_until timestamptz,
      device_bind_token_hash text, customer_phone text, customer_email text, registered_country_code text,
      updated_at timestamptz default now());
    create table email_accounts(id uuid primary key, service_type text, account_mode text, max_slots integer,
      is_active boolean, archived_at timestamptz, integrity_status text default 'healthy', operational_status text default 'active');
    create table account_assignments(order_id uuid primary key, email_account_id uuid, released_at timestamptz);
    create table service_reauth_sessions(id uuid primary key default gen_random_uuid(), order_id uuid, email_account_id uuid,
      service_type text, started_at timestamptz, expires_at timestamptz, closed_at timestamptz);
    create table crunchyroll_mailbox_messages(id uuid primary key, email_account_id uuid,
      received_at timestamptz default clock_timestamp(), expires_at timestamptz default now()+interval '1 hour', encrypted_payload jsonb);
    create table admin_notifications(dedupe_key text primary key, category text, severity text, title text, message text,
      source text, entity_type text, entity_id uuid, action_tab text, action_ref_id text,
      is_read boolean default false, read_at timestamptz, updated_at timestamptz);
    create table mail_delivery_logs(category text);
    create table order_phone_verification_locks(order_id uuid primary key, failed_attempts integer not null default 0,
      locked_until timestamptz, updated_at timestamptz default now());
    create table audit_logs(id bigint generated always as identity, store_id uuid, actor_type text, action text,
      entity_type text, entity_id uuid, metadata jsonb, created_at timestamptz default now());
  `);
  const migrations = new URL('../supabase/migrations/', import.meta.url);
  const evidenceMigration = await readFile(new URL('037_customer_evidence_and_deep_hardening.sql', migrations), 'utf8');
  await pg.exec(evidenceMigration.slice(0, evidenceMigration.indexOf('create or replace function public.capture_device_evidence')));
  await pg.exec(await readFile(new URL('20261129000300_crunchyroll_seat_lock.sql', migrations), 'utf8'));
  await pg.exec(await readFile(new URL('20261202020000_crunchyroll_approval_once.sql', migrations), 'utf8'));
  await pg.exec(await readFile(new URL('20261203010000_crunchyroll_approval_ten_minutes.sql', migrations), 'utf8'));
  await pg.exec(await readFile(new URL('20261203041000_crunchyroll_approval_resume.sql', migrations), 'utf8'));
  await pg.exec(await readFile(new URL('20261204060000_permanent_stream_device.sql', migrations), 'utf8'));
  await pg.exec(await readFile(new URL('20261204080000_crunchyroll_same_device_reset.sql', migrations), 'utf8'));
  await pg.exec(await readFile(new URL('20261204090000_crunchyroll_verified_same_device_reset.sql', migrations), 'utf8'));
  await pg.exec(await readFile(new URL('20261205110000_crunchyroll_approval_window_lifecycle.sql', migrations), 'utf8'));
  await pg.exec(await readFile(new URL('20261205120000_crunchyroll_single_activation_guard.sql', migrations), 'utf8'));
  await pg.exec('alter table public.orders add column locked_os_name text, add column locked_browser_family text, add column crunchyroll_tv_reset_expected_fingerprint text, add column crunchyroll_tv_reset_count integer default 0, add column reference_id text');
  const choiceSql = await readFile(new URL('20261204010000_crunchyroll_permanent_viewing_device.sql',migrations),'utf8');
  await pg.exec(choiceSql.slice(0,choiceSql.indexOf('to service_role;')+'to service_role;'.length)+' commit;');
  await pg.exec(await readFile(new URL('20261212000000_crunchyroll_windows_app_seat.sql', migrations), 'utf8'));
  await pg.exec(await readFile(new URL('../supabase/migrations/20261218140000_direct_order_details.sql', import.meta.url), 'utf8'));
  const previousEnv = {};
  for (const [key,value] of Object.entries({ SUPABASE_URL:'https://seat-test.invalid', SUPABASE_SERVICE_ROLE_KEY:'test-key',
    CREDENTIALS_ENCRYPTION_KEY:'test-credentials', DEVICE_BINDING_SECRET:'test-device-secret', CRUNCHYROLL_GEO_PROXY_SECRET:'test-geo-secret', INBOUND_EMAIL_SECRET:'test-inbound' })) {
    previousEnv[key] = process.env[key]; process.env[key] = value;
  }
  context.after(() => {
    for (const [key,value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const orderId = randomUUID(), accountId = randomUUID(), token = 'test-order-token-0000', portalToken = 'verified-portal-browser';
  const bindingHash = createHash('sha256').update(portalToken).digest('hex');
  const headers = { host:'anime.advpro.app', 'x-device-bind-anchor':portalToken, 'x-vercel-ip-country':'SA', cookie:bindingCookieName(orderId)+'='+portalToken };
  await pg.query("insert into email_accounts(id,service_type,account_mode,max_slots,is_active) values($1,'crunchyroll','shared',4,true)", [accountId]);
  await pg.query(`insert into orders(id,order_number,product_name,service_type,payment_status,status,tracking_token,acknowledged_at,
    expires_at,device_bind_token_hash,customer_phone) values($1,'22','Crunchyroll','crunchyroll','paid','delivered',$2,null,now()+interval '30 days',$3,'0501234567')`,
    [orderId,token,bindingHash]);
  await pg.query("update orders set registered_country_code='SA' where id=$1",[orderId]);
  await pg.query('insert into account_assignments values($1,$2,null)', [orderId,accountId]);
  const {crunchyrollInventoryRow}=await import('../lib/crunchyroll-seat.js');
  const row=crunchyrollInventoryRow({email:'empty@example.test'},{account_mode:'shared'},randomUUID());
  assert.deepEqual(row.encrypted_connection,{});
  assert.equal(row.crunchyroll_profiles.length,4);
  assert.equal(row.auth_mode,'otp');
  const account = { mailbox_alias:'screen@example.test', encrypted_connection:{ password:encryptPassword('seat-password') }, account_mode:'shared' };
  await pg.exec(`
    alter table orders add column if not exists registered_city_name text, add column if not exists has_warranty boolean default true,
      add column if not exists locked_device_fingerprint_hash text;
    alter table account_assignments add column if not exists customer_expires_at timestamptz, add column if not exists status text default 'active';
    alter table email_accounts add column if not exists mailbox_alias text;
    update orders set locked_os_name='iOS',registered_city_name='Riyadh',has_warranty=true,locked_device_fingerprint_hash='verified-test-device';
    update account_assignments set status='active';
  `);
  await pg.exec(await readFile(new URL('20261220183000_otp_gate.sql', migrations),'utf8'));
  await pg.exec(await readFile(new URL('20261220220000_otp_inbound_grace_diagnostics.sql', migrations),'utf8'));
  await pg.exec(await readFile(new URL('20261220233000_otp_single_retry.sql', migrations),'utf8'));
  await pg.exec("update orders set bound_stream_device_type='apple',bound_stream_device_name='iPhone' where id=(select id from orders limit 1)");
  await pg.exec(await readFile(new URL('20261221010000_otp_confirmation.sql', migrations),'utf8'));
  const call=async (action,id,data)=> (await pg.query('select otp_gate($1,$2,$3,$4) result',[action,accountId,id,data])).rows[0].result;
  const policy=otpConsent(false);
  assert.equal(policy.consent_text,'أُقرّ بعدم تغيير أيٍّ من بيانات الحساب أو محاولة تغيير كلمة المرور أو البريد الإلكتروني، وأوافق على أن أي مخالفة تؤدي إلى تسجيل مخالفة رقمية وسحب الحساب دون استرداد المبلغ.');
  assert.equal(otpConsent(true).consent_text,policy.consent_text);
  const proof={...policy,binding:bindingHash,device_binding_hash:bindingHash};
  const resetTime=()=>pg.exec("update orders set otp_requested_at=now()-interval '4 minutes'");
  const mail=(device,location='Riyadh, SA')=>mailEvidence({kind:'login_otp',otp_code:'004321',reported_device_os:device,reported_location:location,received_at:new Date().toISOString(),messageId:randomUUID()});
  await pg.exec('begin');
  assert.equal((await pg.query('select buffer_pre_window_otp($1,$2) result',[accountId,mail('iOS')])).rows[0].result.status,'buffered');
  await pg.query("insert into otp_sessions(account_id,order_id,binding,consent_hash,started_at,expires_at,status) values($1,$2,$3,'test',clock_timestamp(),clock_timestamp()+interval '5 minutes','waiting')",
    [accountId,orderId,bindingHash]);
  assert.equal((await pg.query('select status from otp_sessions where account_id=$1',[accountId])).rows[0].status,'approved');
  await pg.exec('rollback');
  const refreshSql=await readFile(new URL('20261221123000_otp_window_refresh.sql', migrations),'utf8');
  await pg.exec(refreshSql);
  await pg.exec(await readFile(new URL('20261221103000_otp_account_lock.sql', migrations),'utf8'));
  await pg.exec(refreshSql);
  let ticket=null;
  const delivery=async data=>call('mail',null,data);
  context.mock.method(globalThis,'fetch',async (url,opts={})=>{
    const table=new URL(url).pathname.split('/').pop();
    if(table==='take_public_rate_limit')return Response.json(true);
    if(table==='orders')return Response.json([{...(await pg.query('select * from orders where id=$1',[orderId])).rows[0],
      account_assignments:[{email_account_id:accountId,status:'active',email_accounts:account}]}]);
    if(table==='verify_crunchyroll_vault_last4')return Response.json({status:'verified'});
    if(table==='compensation_requests')return ticket==='offline'?new Response(null,{status:503}):Response.json(ticket?[ticket]:[]);
    if(table==='otp_policy')return Response.json([{allow_browser_login:false}]);
    if(table==='otp_gate'){
      const {p_action,p_order,p_data}=JSON.parse(opts.body);
      return Response.json(await call(p_action,p_order,p_data));
    }
    return Response.json([]);
  });
  let requestNumber=0;
  async function api(route,body={},handler=track){
    const res={status(code){this.code=code;return this},setHeader(){return this},json(value){this.body=value;return this}};
    await handler({method:'POST',headers:{...headers,origin:'https://anime.advpro.app','x-real-ip':'192.0.2.'+(++requestNumber)},query:{token,_route:route},body},res);
    return res;
  }
  for(const route of ['messages','open-approval','start-reauth'])assert.equal((await api(route,{},crunchyroll)).code,400);
  for(const route of ['request-otp','poll-otp','verify-otp-device','vault-reveal'])assert.equal((await api(route)).code,403);
  const accept={accepted:true,phoneLast4:'4567',...policy};
  const stale=await api('vault-reveal',{...accept,consent_version:4});
  assert.equal(stale.code,403);
  assert.deepEqual(stale.body.otp_consent,policy);
  const vault=await api('vault-reveal',accept);
  assert.equal(vault.code,200,JSON.stringify(vault.body));
  assert.equal(vault.body.account_email,account.mailbox_alias);
  assert.equal((await api('verify-otp-device',{device_category:'apple',device_label:'iPhone'})).body.status,'ok');
  assert.doesNotMatch(JSON.stringify(vault.body),/password|seat-password|ciphertext/i);
  assert.equal((await delivery(mail('iOS'))).status,'unsolicited_otp_attempt');
  await pg.exec('begin');
  for (const [index,expected] of ['expired_retryable','expired_cooldown'].entries()) {
    assert.equal((await api('request-otp')).body.status,'waiting');
    await pg.exec("update otp_sessions set started_at=now()-interval '301 seconds',expires_at=now()-interval '1 second'");
    if(index===1)await pg.exec("update audit_logs set created_at=now()-interval '11 minutes' where action='crunchyroll_vault_consent'");
    for(let poll=0;poll<2;poll++){
      const result=(await api('poll-otp')).body;
      assert.equal(result.status,expected);
      assert.equal(result.empty_window_retries,index+1);
    }
  }
  await call('consent',orderId,proof);
  assert.equal((await api('request-otp')).body.status,'expired_cooldown');
  await pg.exec('rollback');
  const second=randomUUID();
  await pg.query("insert into orders(id,order_number,service_type,payment_status,status,device_bind_token_hash,expires_at) values($1,'23','crunchyroll','paid','delivered',$2,now()+interval '1 day')",[second,bindingHash]);
  await pg.query("insert into account_assignments(order_id,email_account_id,status) values($1,$2,'active')",[second,accountId]);
  await call('consent',second,proof);
  assert.equal((await call('verify_device',second,{...proof,device_category:'apple',device_label:'iPhone'})).status,'ok');
  assert.equal((await api('request-otp')).body.status,'waiting');
  assert.equal((await call('request',second,proof)).status,'busy_lock');
  assert.equal((await api('request-otp')).code,200);
  await pg.exec('begin');
  const first=(await api('poll-otp')).body;
  assert.ok(first.seconds<=180 && first.seconds>0);
  assert.equal((await call('poll',second,proof)).status,'busy_lock');
  assert.equal((await api('cancel-otp',{window_started_at:first.window_started_at})).body.status,'ready_primary');
  const late={...mail('iOS'),received_at:new Date(Date.now()-1500).toISOString()};
  const next=await call('request',second,proof);
  assert.equal(next.status,'waiting');
  assert.equal((await delivery(late)).status,'unsolicited_otp_attempt');
  assert.equal((await call('poll',second,proof)).status,'waiting');
  await call('cancel',second,{...proof,window_started_at:next.window_started_at});
  const reopened=(await api('request-otp')).body;
  assert.equal(reopened.status,'waiting');
  assert.equal((await api('cancel-otp',{window_started_at:first.window_started_at})).body.status,'waiting');
  await pg.query("select pg_sleep(0.005)");
  assert.equal((await delivery(mail('iOS'))).status,'approved');
  assert.equal((await call('poll',second,proof)).status,'busy_lock');
  assert.equal((await api('poll-otp')).body.otp_code,'004321');
  assert.equal((await call('poll',second,proof)).status,'busy_lock');
  assert.equal((await call('request',second,proof)).status,'busy_lock');
  const before=await call('poll',orderId,proof);
  const newer={...mailEvidence({kind:'login_otp',otp_code:'012987',reported_device_os:'iOS',reported_location:'Riyadh, SA',received_at:new Date().toISOString(),messageId:randomUUID()}),imap_uid:22};
  assert.equal((await delivery(newer)).status,'approved');
  assert.equal((await delivery(newer)).status,'duplicate');
  assert.equal((await delivery({...mail('iOS'),received_at:newer.received_at,imap_uid:21})).status,'older_code');
  assert.equal((await delivery(mail('Android'))).status,'otp_resend_mismatch');
  const after=await call('poll',orderId,proof);
  assert.equal(publicOtp(after).otp_code,'012987');
  assert.equal(after.remaining,before.remaining);
  assert.equal(after.reveal_expires_at,before.reveal_expires_at);
  await pg.query("update otp_sessions set expires_at=now()-interval '1 second' where order_id=$1",[orderId]);
  assert.equal((await call('poll',second,proof)).status,'ready_primary');
  assert.equal((await call('request',second,proof)).status,'waiting');
  assert.equal((await api('poll-otp')).body.otp_code,'012987');
  assert.equal((await call('poll',second,proof)).sealed,null);
  assert.equal((await call('poll',second,proof)).empty_window_retries,0);
  await pg.exec('rollback');
  await pg.exec('begin');
  const alert=mailEvidence({kind:'login_confirmed',reported_device_os:'Safari iOS',reported_location:'Riyadh, SA',received_at:new Date().toISOString(),messageId:randomUUID()});
  assert.equal((await delivery(alert)).status,'blocked_browser');
  assert.equal((await delivery(alert)).status,'duplicate');
  const warned=(await api('poll-otp')).body;
  assert.equal(warned.status,'blocked_browser');
  assert.match(warned.message,/إشعار/);
  assert.equal(warned.browser_strikes,0);
  assert.equal(warned.remaining,3);
  assert.doesNotMatch(JSON.stringify(warned),/004321|sealed|otp_code|تجميد/);
  await pg.exec('rollback');
  const attempt=mail('Safari iOS');
  assert.equal((await delivery(attempt)).status,'browser_login_attempt');
  assert.equal((await delivery(attempt)).status,'duplicate');
  const denied=(await api('poll-otp')).body;
  assert.equal(denied.status,'blocked_browser');
  assert.equal(denied.remaining,2);
  assert.doesNotMatch(JSON.stringify(denied),/004321|sealed|otp_code|https?:/);
  await resetTime();await api('request-otp');await delivery(mail('Chrome Windows'));
  const repeat=(await api('poll-otp')).body;
  assert.equal(repeat.status,'blocked_browser');
  assert.doesNotMatch(JSON.stringify(repeat),/004321|sealed|otp_code|تجميد/);
  assert.deepEqual((await pg.query('select browser_strikes,vault_frozen,warranty_voided,has_warranty from orders where id=$1',[orderId])).rows[0],
    {browser_strikes:2,vault_frozen:false,warranty_voided:false,has_warranty:true});
  await call('unfreeze',orderId,{});await call('reset_quota',orderId,{});
  for(const [device,location,status] of [['iOS','Paris, FR','blocked'],['Android','Riyadh, SA','blocked'],['iOS','Jeddah, SA','allowed_with_note']]){
    await pg.exec("update otp_sessions set expires_at=now()-interval '1 second'");
    await resetTime();await api('request-otp');
    const prior=(await api('poll-otp')).body;
    assert.equal((await delivery(mail(device,location))).status,status);
    if(status==='blocked'){
      const refused=(await api('poll-otp')).body;
      assert.equal(refused.status,device==='Android'?'blocked_device_mismatch':'blocked_country');
      assert.equal(refused.remaining,prior.remaining);
      assert.equal(refused.reset_login_used,false);
      assert.doesNotMatch(JSON.stringify(refused),/004321|sealed|otp_code|Paris|Android/);
    }
  }
  const polls=await Promise.all([api('poll-otp'),api('poll-otp')]);
  assert.equal(polls.filter(p=>p.body.otp_code==='004321').length,2);
  assert.doesNotMatch(JSON.stringify(polls),/https?:|sealed|password/);
  await pg.exec("update email_accounts set account_mode='private'");
  await pg.exec("update otp_sessions set reveal_expires_at=now()-interval '1 second',sealed=null");
  await pg.exec("update otp_sessions set expires_at=now()-interval '1 second'");
  const privateProof={...proof,...otpConsent(true)};
  await call('reset_quota',orderId,{});await resetTime();
  await call('consent',orderId,privateProof);
  await call('request',orderId,privateProof);
  assert.equal((await delivery(mail('iOS'))).status,'approved');
  assert.equal(publicOtp(await call('poll',orderId,privateProof)).otp_code,'004321');
  for(const subject of ['Reset password','Change email']){
    await resetTime();await call('unfreeze',orderId,{});await call('request',orderId,privateProof);
    const danger=classifyOtpMail({subject,text:'https://example.test/reset?token=secret'});
    assert.equal((await delivery(mailEvidence({...danger,messageId:randomUUID(),received_at:new Date().toISOString()}))).status,'forbidden_email_action');
    assert.equal((await call('poll',orderId,privateProof)).status,'frozen');
  }
  await call('unfreeze',orderId,{});
  await call('exceptional_reset',orderId,{reason:'verified master-account outage'});
  await pg.exec("update email_accounts set account_mode='shared'");
  await call('consent',orderId,proof);
  assert.equal((await call('request',orderId,proof)).status,'waiting');
  assert.equal((await delivery(mail('iOS'))).status,'approved');
  assert.equal(publicOtp(await call('poll',orderId,proof)).otp_code,'004321');
  const confirmed=(device='iOS')=>mailEvidence({kind:'login_confirmed',reported_device_os:device,reported_location:'Riyadh, SA',received_at:new Date().toISOString(),messageId:randomUUID()});
  assert.equal((await delivery(confirmed('Windows 11'))).status,'otp_confirmation_mismatch');
  assert.equal((await call('poll',orderId,proof)).primary_login_used,false);
  assert.equal((await delivery(confirmed('iPhone (iOS 18)'))).status,'login_confirmed');
  const login=await call('poll',orderId,proof);
  assert.equal(login.verified_crunchyroll_client,'iOS');
  assert.equal(seatStatus({...login,bound_stream_device_type:'apple'}).verified,true);
  assert.equal(login.sealed,undefined);
  assert.equal((await call('poll',orderId,proof)).status,'login_confirmed_reset_available');
  await pg.query("update otp_sessions set consent_hash='old' where order_id=$1",[orderId]);
  assert.equal((await api('vault-reveal',accept)).code,200);
  assert.equal((await api('poll-otp')).body.status,'login_confirmed_reset_available');
  ticket='offline';
  assert.equal((await api('poll-otp')).body.status,'login_confirmed_reset_unavailable');
  assert.equal((await api('request-otp')).code,503);
  ticket={reset_status:'pending_admin',proof_image_mime:'image/jpeg',raw_device_name:'iPhone',raw_os_version:'iOS 18'};
  const review=(await api('poll-otp')).body;
  assert.equal(review.status,'reset_pending_admin');
  assert.equal(review.proof_image_attached,true);
  ticket={reset_status:'rejected',decision_reason:'test'};
  assert.equal((await api('poll-otp')).body.status,'reset_rejected');
  ticket={reset_status:'approved_ready',reset_approved_expires_at:new Date(Date.now()-1000).toISOString()};
  assert.equal((await api('poll-otp')).body.status,'reset_approval_expired');
  ticket.reset_approved_expires_at=new Date(Date.now()+86400000).toISOString();
  assert.equal((await api('poll-otp')).body.status,'reset_approved_ready');
  assert.equal((await api('request-otp')).body.status,'reset_confirmation_required');
  assert.equal((await call('request',orderId,proof)).status,'reset_confirmation_required');
  const resetWindow=(await api('request-otp',{reset_confirmed:true})).body;
  assert.equal(resetWindow.status,'waiting');
  assert.equal(resetWindow.seconds,300);
  assert.equal((await delivery(mail('Android'))).status,'device_mismatch_otp');
  const mismatch=(await api('poll-otp')).body;
  assert.equal(mismatch.status,'blocked_device_mismatch');
  assert.equal(mismatch.reset_login_used,false);
  assert.equal((await api('request-otp',{reset_confirmed:true})).body.status,'waiting');
  assert.equal((await delivery(mail('iOS'))).status,'approved');
  assert.equal((await delivery(confirmed())).status,'login_confirmed');
  assert.equal((await call('poll',orderId,proof)).status,'login_confirmed_final');
  assert.equal((await call('request',orderId,{...proof,reset_confirmed:true})).status,'login_confirmed_final');
  assert.doesNotMatch(JSON.stringify((await pg.query('select metadata from audit_logs')).rows),/004321|https?:|ciphertext/);
});

test('Arabic login notice matches iOS and country without treating a code or attempt as success',()=>{
  const subject='تسجيل دخول جديد إلى حسابك في Crunchyroll';
  const text='قريب Khamis Mushait, SA\niOS';
  const notice=classifyOtpMail({subject,text});
  assert.equal(notice.kind,'login_confirmed');
  const evidence=mailEvidence({...notice,messageId:randomUUID(),received_at:new Date().toISOString()});
  assert.equal(evidence.family,'apple');
  assert.equal(evidence.country,'SA');
  for(const prefix of ['حدثت محاولة تسجيل دخول','كود الدخول: 123456','فشل تسجيل الدخول']){
    assert.notEqual(classifyOtpMail({subject,text:prefix+'\n'+text}).kind,'login_confirmed');
  }
});

test('a revealed code never implies login and the confirmation wait has a server-side deadline',()=>{
  const session={status:'revealed',window_started_at:'2026-12-21T08:00:00Z',server_now:'2026-12-21T08:10:00Z'};
  assert.equal(publicOtp(session).status,'revealed');
  session.server_now='2026-12-21T08:10:01Z';
  assert.deepEqual(publicOtp(session),{status:'confirmation_timeout'});
  assert.equal(publicOtp({...session,status:'login_confirmed_reset_available'}).status,'login_confirmed_reset_available');
});

test('login mail requires trusted domain and isolated code, device and location',()=>{
  assert.equal(classifyOtpMail({subject:'New sign-in on your Crunchyroll account',text:'Device name: iPhone (iOS 18)\nLocation: Riyadh, SA'}).reported_device_os,'iPhone (iOS 18)');
  assert.equal(classifyOtpMail({subject:'Successful login',text:'Location: Riyadh, SA'}).drop_reason,'device_or_location_missing');
  assert.equal(seatStatus({bound_stream_device_type:'apple',primary_login_used:false}).verified,false);
  assert.deepEqual(classifyOtpMail({subject:'Successful login',text:'Device: iOS\nLocation: Riyadh, SA'}),
    {kind:'login_confirmed',reported_device_os:'iOS',reported_location:'Riyadh, SA'});
  assert.equal(trustedSender('x@crunchyroll.com.evil','x@crunchyroll.com'),false);
  assert.equal(trustedSender('x@crunchyroll.com','x@crunchyroll.com','mx; spf=fail'),false);
  const text='تسجيل الدخول لمرة واحدة هو 004321  حدثت محاولة تسجيل دخول من الموقع التالي قريب Khamis Mushait, SA iOS لإكمال تسجيل الدخول إلى حسابك في Crunchyroll، يرجى إدخال الكود (004321) في حقل كود الدخول لمرة واحدة، أو انقر على الزر أدناه.';
  assert.deepEqual(classifyOtpMail({text}),{kind:'login_otp',otp_code:'004321',reported_device_os:'iOS',reported_location:'Khamis Mushait, SA'});
  const subject='Your Crunchyroll login code',html='<p>Login code: 004321</p><p>Device: Android</p><p>Location: Jeddah, SA</p>';
  assert.equal(classifyOtpMail({subject,html}).otp_code,'004321');
  assert.equal(classifyOtpMail({subject,html:html+'<a href="https://example.test/reset-password">x</a>'}).kind,'forbidden_account_action');
  assert.equal(classifyOtpMail({subject:'Sale',html}).kind,'ignored_other');
  assert.equal(detectBrowserAttempt('webOS TV'),false);
  assert.equal(detectBrowserAttempt('Chrome/130'),true);
});
