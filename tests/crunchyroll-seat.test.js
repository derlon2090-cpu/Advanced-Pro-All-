import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { ImapFlow } from 'imapflow';
import { encryptImapSecret } from '../lib/gmail-imap.js';
import crunchyroll from '../api/public/crunchyroll.js';
import track from '../api/public/track.js';
import { otpConsent, mailEvidence, publicOtp, detectBrowserAttempt } from '../lib/otp-gate.js';
import { classifyOtpMail, trustedSender } from '../lib/otp-mail.js';
import inboundEmail from '../api/webhooks/email.js';
import { encryptPassword } from '../lib/account-credentials.js';
import { bindingCookieName } from '../lib/device-binding.js';
import { sessionProof } from '../lib/session-proof.js';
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
  await pg.exec(`
    alter table email_accounts add column health_checked_at timestamptz default now(), add column imap_fail_count integer default 0;
    alter table account_assignments add column assigned_at timestamptz default now(), add column profile_number integer;
    create table device_access_events(id uuid primary key default gen_random_uuid(),order_id uuid,physical_core_hash text,device_name text,decision text,occurred_at timestamptz default now(),country_code text,city_name text);
    create table mail_security_events(id uuid default gen_random_uuid(),provider_message_id text unique,email_account_id uuid,event_type text,received_at timestamptz,suspected_order_id uuid,attribution_basis text);
    create table compensation_requests(id uuid,order_id uuid,status text,review_mode text,ticket_category text,evidence_image_hash text,decision_reason text);
    create function customer_reset_order_device(uuid,text,text,text,jsonb) returns text language sql as $$select 'OK'::text$$;
    create function admin_resolve_compensation(uuid,boolean) returns boolean language sql as $$select false$$;
    create function auto_replace_order_account(uuid) returns boolean language sql as $$select false$$;
  `);
  await pg.exec(await readFile(new URL('20261221210000_session_proof.sql',migrations),'utf8'));
  await pg.exec(await readFile(new URL('20261221220000_manual_login_attempt.sql',migrations),'utf8'));
  const delivery=async data=>call('mail',null,data);
  let imapFixture,servedOrder=orderId;
  context.mock.method(globalThis,'fetch',async (url,opts={})=>{
    const table=new URL(url).pathname.split('/').pop();
    if(imapFixture && table==='email_accounts'){
      if(opts.method==='PATCH')return new Response(null,{status:204});
      imapFixture.lookups++;
      const query=new URL(url).searchParams;
      assert.equal(query.get('otp_sessions.order_id'),'eq.'+servedOrder);
      assert.equal(query.get('otp_sessions.status'),'eq.waiting');
      const result=await pg.query('select a.id,a.mailbox_alias,a.imap_app_password_enc,a.imap_last_checked_at from email_accounts a join otp_sessions s on s.account_id=a.id where a.id=$1 and s.started_at=$2',
        [accountId,query.get('otp_sessions.started_at').slice(3)]);
      return Response.json(result.rows);
    }
    if(imapFixture && table==='claim_imap_sync_slot'){
      imapFixture.claims++;
      const {p_account_id,p_cooldown_seconds}=JSON.parse(opts.body);
      assert.ok([9,15].includes(p_cooldown_seconds));
      const result=await pg.query('select claim_imap_sync_slot($1,$2) claim',[p_account_id,p_cooldown_seconds]);
      return Response.json(result.rows[0].claim);
    }
    if(imapFixture && table==='record_otp_imap_sync'){
      const d=JSON.parse(opts.body);
      await pg.query('select record_otp_imap_sync($1,$2,$3,$4,$5,$6,$7)',
        [d.p_order,d.p_account,d.p_started,d.p_status,d.p_rejection,d.p_received,d.p_result]);
      return new Response(null,{status:204});
    }
    if(table==='take_public_rate_limit')return Response.json(true);
    if(table==='orders')return Response.json([{...(await pg.query('select * from orders where id=$1',[servedOrder])).rows[0],
      account_assignments:[{email_account_id:accountId,status:'active',email_accounts:account}]}]);
    if(table==='verify_crunchyroll_vault_last4')return Response.json({status:'verified'});
    if(table==='compensation_requests')assert.fail('No reset tickets should be read');
    if(table==='otp_policy')return Response.json([{account_mode:'shared',allow_browser_login:false},{account_mode:'private',allow_browser_login:false}]);
    if(table==='otp_sessions'){
      const query=new URL(url).searchParams;
      assert.equal(query.get('select'),'device,binding,consent_hash');
      const params=['account_id','order_id','started_at','status'].map(k=>query.get(k).slice(3));
      return Response.json((await pg.query('select device,binding,consent_hash from otp_sessions where account_id=$1 and order_id=$2 and started_at=$3 and status=$4',params)).rows);
    }
    if(table==='customer_correct_android_platform'){
      const d=JSON.parse(opts.body);
      return Response.json((await pg.query('select customer_correct_android_platform($1,$2,$3,$4,$5,$6,$7) r',
        [d.p_order,d.p_account,d.p_binding,d.p_proof,d.p_country,d.p_observed,d.p_apply])).rows[0].r);
    }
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
  await context.test('Gmail Sign-in Code → poll-otp → SQL gate checks early proof, approves matching mail and deduplicates',async t=>{
    const oldKey=process.env.IMAP_ENCRYPTION_KEY;
    process.env.IMAP_ENCRYPTION_KEY='b'.repeat(64);
    t.after(async()=>{
      imapFixture=undefined;
      if(oldKey===undefined)delete process.env.IMAP_ENCRYPTION_KEY;
      else process.env.IMAP_ENCRYPTION_KEY=oldKey;
      await pg.exec('rollback');
    });
    const sql=await readFile(new URL('20261229170000_otp_closure.sql',migrations),'utf8');
    await pg.exec(sql.replace(/commit;\s*$/i,''));
    await pg.exec('alter table email_accounts add column last_imap_error text, add column imap_circuit_opened_at timestamptz, add column health_failure_reason text');
    const migration=await readFile(new URL('20261230120000_otp_imap_diagnostics.sql',migrations),'utf8');
    await pg.exec(migration.replace(/^begin;/i,'').replace(/commit;\s*$/i,''));
    const budget=await readFile(new URL('20261231120000_otp_poll_budget.sql',migrations),'utf8');
    for(let i=0;i<2;i++)await pg.exec(budget.replace(/^begin;/i,'').replace(/commit;\s*$/i,''));
    for(const file of ['20270101150000_adaptive_imap.sql','20270101150100_salla_backup_schedule.sql','20270101150200_verified_otp_grace.sql','20270101180000_on_demand_imap.sql','20270101193000_verified_receipt_window.sql','20270101233000_imap_early_window.sql']){
      const sql=await readFile(new URL(file,migrations),'utf8');
      for(let i=0;i<2;i++)await pg.exec(sql.replace(/^begin;/i,'').replace(/commit;\s*$/i,''));
    }
    assert.equal((await pg.query("select has_function_privilege('authenticated','claim_imap_sync_slot(uuid,int)','execute') allowed")).rows[0].allowed,false);
    for(const role of ['anon','authenticated','service_role']){
      const signature='verified_otp_grace(uuid,uuid,timestamptz,timestamptz,jsonb)';
      assert.equal((await pg.query("select has_function_privilege($1::name,$2::text,'execute') allowed",[role,signature])).rows[0].allowed,false);
    }
    const diagnostic=async()=> (await pg.query('select otp_imap_diagnostic($1) d',[orderId])).rows[0].d;
    assert.equal((await diagnostic()).link_error,'no_imap_link');
    assert.equal((await pg.query("select has_function_privilege('authenticated','otp_imap_diagnostic(uuid)','execute') allowed")).rows[0].allowed,false);
    assert.equal((await pg.query("select has_table_privilege('anon','otp_imap_state','select') allowed")).rows[0].allowed,false);
    imapFixture={id:accountId,mailbox_alias:'fixture@gmail.com',service_type:'crunchyroll',is_active:true,claims:0,lookups:0,
      imap_app_password_enc:encryptImapSecret('testpasswordonly')};
    await pg.query("update email_accounts set mailbox_alias=$1,imap_app_password_enc=$2",
      [imapFixture.mailbox_alias,imapFixture.imap_app_password_enc]);
    await pg.exec("update orders set locked_device_fingerprint_hash=repeat('b',64); update account_assignments set profile_number=2");
    let uid=1,arrival=null;
    const subject='Your Crunchyroll Sign-in Code: 775031',sender='hello@mail.crunchyroll.com';
    assert.equal(trustedSender(sender,sender),true);
    let text='Near Riyadh, SA\r\niOS';
    assert.equal(classifyOtpMail({subject,text}).otp_code,'775031');
    assert.equal(classifyOtpMail({subject}).drop_reason,'device_or_location_missing');
    assert.equal(classifyOtpMail({subject,text:text+'\nVerification code: 123456'}).drop_reason,'otp_code_conflict');
    for(const name of ['connect','logout','close'])t.mock.method(ImapFlow.prototype,name,async()=>{});
    t.mock.method(ImapFlow.prototype,'getMailboxLock',async()=>({release(){}}));
    t.mock.method(ImapFlow.prototype,'search',async()=>[uid]);
    t.mock.method(ImapFlow.prototype,'fetch',async function*(){
      yield {uid,internalDate:arrival,source:Buffer.from([
        'From: Crunchyroll <'+sender+'>','Subject: '+subject,'Message-ID: <fixture-'+uid+'@example.test>','',text
      ].join('\r\n'))};
    });
    await t.test('first Gmail poll recovers an 8.11s early Android OTP on its bound Linux browser and never reopens IMAP',async()=>{
      await pg.exec('savepoint android_early');
      const oldArrival=arrival,oldText=text;
      try{
        servedOrder=randomUUID();
        headers.cookie=bindingCookieName(servedOrder)+'='+portalToken;
        headers['user-agent']='Mozilla/5.0 (X11; Linux x86_64) Chrome/130';
        await pg.query("insert into orders(id,order_number,product_name,service_type,payment_status,status,tracking_token,expires_at,device_bind_token_hash,customer_phone,locked_device_fingerprint_hash,registered_country_code,locked_os_name) values($1,'23','Crunchyroll','crunchyroll','paid','delivered',$2,now()+interval '1 day',$3,'0501234567',repeat('c',64),'SA','Linux')",[servedOrder,token,bindingHash]);
        await pg.query("insert into account_assignments(order_id,email_account_id,assigned_at,profile_number,status) values($1,$2,now()-interval '1 day',3,'active')",[servedOrder,accountId]);
        assert.equal((await api('vault-reveal',accept)).code,200);
        assert.equal((await api('verify-otp-device',{device_category:'android',device_label:'Android',normalized:'Android',final_confirmed:true})).body.status,'ok');
        await pg.query("update device_access_events set vault_opened_at=clock_timestamp()-interval '50 seconds' where decision='vault_opened' and order_id=$1",[servedOrder]);
        await pg.query("update orders set device_locked_at=clock_timestamp()-interval '30 seconds' where id=$1",[servedOrder]);
        await pg.query("update device_access_events set declaration_locked_at=(select device_locked_at from orders where id=$1) where order_id=$1 and decision='declaration_locked'",[servedOrder]);
        const opened=(await api('request-otp')).body;
        assert.equal(opened.status,'waiting');
        arrival=new Date(Date.parse(opened.window_started_at)-8110);
        text='Near Riyadh, SA\r\nAndroid';
        const first=(await api('poll-otp')).body;
        assert.equal(first.status,'revealed');
        assert.equal(first.otp_code,'775031');
        assert.equal((await api('poll-otp')).body.otp_code,'775031');
        assert.equal(ImapFlow.prototype.connect.mock.callCount(),1);
        const {rows:[stored]}=await pg.query('select code_received_at<started_at as early from otp_sessions where order_id=$1',[servedOrder]);
        assert.equal(stored.early,true);
      }finally{
        await pg.exec('rollback to savepoint android_early');
        servedOrder=orderId;
        headers.cookie=bindingCookieName(orderId)+'='+portalToken;
        delete headers['user-agent'];
        arrival=oldArrival;text=oldText;uid++;
        imapFixture.claims=imapFixture.lookups=0;
        ImapFlow.prototype.connect.mock.resetCalls();
      }
    });
    assert.equal((await api('vault-reveal',accept)).code,200);
    assert.equal((await api('verify-otp-device',{device_category:'apple',device_label:'iPhone',normalized:'iPhone',final_confirmed:true})).body.status,'ok');
    const claim=async seconds=>(await pg.query('select claim_imap_sync_slot($1,$2) claim',[accountId,seconds])).rows[0].claim;
    await t.test('claim_imap_sync_slot rejects an idle account and poll-otp skips IMAP',async()=>{
      assert.equal((await pg.query('select claim_imap_sync_slot($1) claim',[accountId])).rows[0].claim,false);
      assert.equal((await api('poll-otp')).body.status,'ready_primary');
      assert.equal(imapFixture.claims,0);
      assert.equal(imapFixture.lookups,0);
    });
    const window=(await api('request-otp')).body;
    assert.equal(window.status,'waiting');
    assert.equal(window.seconds,120);
    const allowScan=()=>pg.exec("update email_accounts set imap_last_checked_at=clock_timestamp()-interval '16 seconds',imap_sync_locked_until=clock_timestamp()-interval '1 second'");
    await t.test('new buyer gets a first scan even at capacity, while failed, inactive and delivered seats cannot claim',async()=>{
      await pg.exec("savepoint eligible; update email_accounts set max_slots=1,account_mode='private'");
      assert.equal(await claim(9),true);
      await pg.exec("rollback to savepoint eligible");
      for(const change of [
        "update email_accounts set operational_status='quarantined'",
        "update email_accounts set imap_circuit_opened_at=now()",
        "update account_assignments set released_at=now()",
        "update orders set otp_last_delivery_at=now()",
        "update orders set primary_login_used=true",
        "update orders set device_bind_token_hash='changed'",
        "update orders set payment_status='refunded'"
      ]){
        await pg.exec(change);
        assert.equal(await claim(9),false,change);
        await pg.exec("rollback to savepoint eligible");
      }
      for(const failure of ['auth_failed','decrypt_failed']){
        await pg.query("update email_accounts set last_imap_error=$1",[failure]);
        const [paused]=(await pg.query("select operational_status,imap_circuit_opened_at from email_accounts")).rows;
        assert.equal(paused.operational_status,'quarantined');
        assert.ok(paused.imap_circuit_opened_at);
        assert.equal((await pg.query("select count(*)::int n from admin_notifications where source='imap-on-demand'")).rows[0].n,1);
        await allowScan();
        assert.equal(await claim(9),false);
        await pg.exec("rollback to savepoint eligible");
      }
    });
    await t.test('DB guard is 5s on first hit, 9s during burst and 15s after 30s, regardless of client inputs',async()=>{
      await pg.exec("savepoint periods; update email_accounts set imap_last_checked_at=clock_timestamp()-interval '3 seconds'");
      assert.equal(await claim(1),false);
      await pg.exec("update email_accounts set imap_last_checked_at=clock_timestamp()-interval '6 seconds', imap_sync_locked_until=clock_timestamp()+interval '6 seconds'");
      for(const [seconds,expected] of [[1,9],[99,15]]){
        if(expected===15)await pg.exec("update otp_sessions set started_at=clock_timestamp()-interval '31 seconds'");
        assert.equal(await claim(seconds),true);
        assert.equal((await pg.query('select extract(epoch from imap_sync_locked_until-imap_last_checked_at)::int duration from email_accounts where id=$1',[accountId])).rows[0].duration,expected);
        assert.equal(await claim(seconds),false);
        await allowScan();
      }
      await pg.exec('rollback to savepoint periods');
      await pg.exec("savepoint expired; update otp_sessions set expires_at=clock_timestamp()-interval '1 second'");
      assert.equal(await claim(12),false);
      await pg.exec('rollback to savepoint expired');
      assert.equal((await api('restore-otp')).body.status,'waiting');
      assert.equal(imapFixture.claims,0);
    });
    async function setEarlyProof(seconds){
      const stamp=(await pg.query("select (started_at-make_interval(secs=>$1))::text stamp from otp_sessions where order_id=$2",[seconds,orderId])).rows[0].stamp;
      await pg.query("update account_assignments set assigned_at=$1::timestamptz-interval '10 minutes' where order_id=$2",[stamp,orderId]);
      await pg.query("update orders set device_locked_at=$1::timestamptz-interval '1 second' where id=$2",[stamp,orderId]);
      await pg.query("update device_access_events set vault_opened_at=$1::timestamptz-interval '3 seconds' where decision='vault_opened' and order_id=$2",[stamp,orderId]);
      await pg.query("update device_access_events set declaration_locked_at=$1::timestamptz-interval '1 second' where decision in ('declaration_locked','session_intent') and order_id=$2",[stamp,orderId]);
      await pg.query("update device_access_events set observed_family=$1 where decision='session_intent' and order_id=$2",['apple',orderId]);
      return stamp;
    }
    await t.test('10s early: only unused mail for the same bound session, device, and country without contention',async()=>{
      for(const mode of ['verified','imap','late','contested','other_vault','already_linked','wrong_proof','wrong_country','wrong_device','missing','wrong_binding','wrong_browser','late_device','previous_link','browser_login','late_vault','wrong_platform','expired_vault','late_confirm','other_account']){
        await pg.exec('savepoint early');
        const event=mail('iOS');
        event.received_at=await setEarlyProof(mode==='late'?10.001:10);
        if(!['missing','verified'].includes(mode))event.imap_uid=77;
        if(['verified','previous_link'].includes(mode))await pg.query("insert into mail_security_events(provider_message_id,email_account_id,event_type,received_at,mail_received_at,suspected_order_id,attribution_basis,linked_event_id,verdict) select $1,account_id,'login_otp',$2,$2,order_id,'verified_session_proof',vault_event_id,'MATCH' from device_access_events where decision='session_intent' and order_id=$3",[event.message_id,event.received_at,orderId]);
        if(mode==='previous_link')await pg.query("update mail_security_events set suspected_order_id=$1 where provider_message_id=$2",[randomUUID(),event.message_id]);
        if(mode==='contested')await pg.query("insert into device_access_events(account_id,order_id,decision,session_intent_at) values($1,$2,'busy_intent',$3)",[accountId,randomUUID(),event.received_at]);
        if(mode==='other_vault')await pg.query("insert into device_access_events(account_id,order_id,decision,vault_opened_at) values($1,$2,'vault_opened',$3)",[accountId,randomUUID(),event.received_at]);
        if(mode==='already_linked')await pg.query('insert into otp_receipts(message_id) values($1)',[event.message_id]);
        if(mode==='wrong_proof')await pg.exec("update device_access_events set session_proof_hash=repeat('c',64) where decision='vault_opened'");
        if(mode==='wrong_country')event.country='FR';
        if(mode==='wrong_device')event.family='android';
        if(mode==='wrong_binding')await pg.exec("update otp_sessions set binding=repeat('c',64)");
        if(mode==='wrong_browser')await pg.exec("update device_access_events set physical_core_hash='wrong' where decision='session_intent'");
        if(mode==='late_device')await pg.exec("update device_access_events set declaration_locked_at=clock_timestamp() where decision='declaration_locked'");
        if(mode==='browser_login')event.browser=true;
        if(mode==='late_vault')await pg.exec("update device_access_events set vault_opened_at=clock_timestamp() where decision='vault_opened'");
        if(mode==='wrong_platform')await pg.exec("update device_access_events set observed_family='windows' where decision='session_intent'");
        if(mode==='expired_vault')await pg.exec("update device_access_events set vault_opened_at=clock_timestamp()-interval '11 minutes' where decision='vault_opened'");
        if(mode==='late_confirm'){event.kind='login_confirmed';event.browser=false}
        if(mode==='other_account')await pg.query("update device_access_events set account_id=$1 where decision='declaration_locked'",[randomUUID()]);
        const result=await delivery(event);
        const approved=['verified','imap'].includes(mode);
        if(mode==='late_confirm')assert.notEqual(result.status,'approved');
        else assert.equal(result.status,approved?'approved':mode==='already_linked'?'duplicate':'unsolicited_otp_attempt',mode);
        if(approved){
          assert.equal((await delivery(event)).status,'duplicate');
          assert.equal((await api('poll-otp')).body.otp_code,'004321');
          assert.equal(imapFixture.claims,0);
        }
        await pg.exec('rollback to savepoint early');
      }
    });
    arrival=new Date(Date.parse(window.window_started_at)-20000);
    const burst=await Promise.all([api('poll-otp'),api('poll-otp'),api('poll-otp')]);
    const early=burst.find(r=>!r.body.sync_throttled).body;
    assert.equal(burst.filter(r=>r.body.status==='waiting'&&r.body.sync_throttled===true).length,2);
    assert.equal(early.status,'waiting');
    assert.equal(early.code,'MAIL_FRESH_REQUIRED');
    assert.doesNotMatch(JSON.stringify(early),/775031|outside_window|imap|sealed/i);
    assert.equal((await diagnostic()).rejection_reason,'outside_window');
    await t.test('intermediate polls use the DB snapshot and stale snapshots still share the adaptive DB lock',async()=>{
      const claims=imapFixture.claims;
      account.imap_last_checked_at=new Date().toISOString();
      assert.equal((await api('poll-otp')).body.sync_throttled,true);
      assert.equal(imapFixture.claims,claims);
      delete account.imap_last_checked_at;
      const polls=await Promise.all([api('poll-otp'),api('poll-otp'),api('poll-otp')]);
      assert.ok(polls.every(r=>r.body.status==='waiting'&&r.body.sync_throttled===true));
      assert.equal(imapFixture.lookups,1);
      assert.equal(ImapFlow.prototype.connect.mock.callCount(),1);
      await pg.exec("update email_accounts set imap_sync_locked_until=clock_timestamp()+interval '2 seconds'");
      assert.equal((await api('poll-otp')).body.sync_throttled,true);
      assert.equal(imapFixture.lookups,1);
      assert.equal(ImapFlow.prototype.connect.mock.callCount(),1);
    });
    await allowScan();
    uid++;
    text='Location: Riyadh, SA';
    arrival=new Date();
    const incomplete=(await api('poll-otp')).body;
    assert.equal(incomplete.status,'waiting');
    assert.doesNotMatch(JSON.stringify(incomplete),/775031|device_missing|device_or_location_missing|Riyadh|imap|sealed/i);
    const rejected=await diagnostic();
    assert.equal(rejected.rejection_reason,'device_or_location_missing');
    assert.equal(rejected.parsed_result,'device_missing');
    await allowScan();
    assert.doesNotMatch(JSON.stringify(rejected),/775031|Riyadh|fixture|sealed|otp_code/);
    text='Near Riyadh, SA\r\niOS';
    uid++;
    arrival=new Date();
    const active=(await api('poll-otp')).body;
    assert.equal(active.otp_code,'775031');
    const accepted=await diagnostic();
    assert.equal(accepted.sync_status,'ok');
    assert.equal(accepted.parsed_result,'approved');
    assert.ok(Number.isFinite(Date.parse(accepted.parsed_at)));
    assert.equal(Date.parse(accepted.parsed_received_at),arrival.getTime());
    assert.doesNotMatch(JSON.stringify(accepted),/775031|fixture|imap:v1|sealed|otp_code/);
    const connections=ImapFlow.prototype.connect.mock.callCount();
    assert.ok(connections>1);
    await allowScan();
    assert.equal(await claim(12),false);
    const claims=imapFixture.claims;
    await api('poll-otp');
    await api('status-otp');
    assert.equal(imapFixture.claims,claims);
    assert.equal(ImapFlow.prototype.connect.mock.callCount(),connections);
    const repeat=await diagnostic();
    assert.equal(repeat.rejection_reason,accepted.rejection_reason);
    assert.equal(repeat.parsed_result,'approved');
    assert.equal(repeat.parsed_at,accepted.parsed_at);
    await t.test('a displayed OTP cannot be replaced and only an owner grant allows a new bound window',async()=>{
      await pg.exec('savepoint grant_test');
      const last=(await pg.query("select otp_last_delivery_at from orders where id=$1",[orderId])).rows[0];
      assert.ok(last.otp_last_delivery_at);
      const resend=mail('iOS');
      assert.equal((await delivery(resend)).status,'older_code');
      const grant=async()=> (await pg.query("select manage_login_attempt($1,'owner','grant_login','manual review',null) r",[orderId])).rows[0].r.status;
      assert.notEqual(await grant(),'ok');
      await pg.exec("update device_access_events set otp_expires_at=clock_timestamp()-interval '1 minute' where decision='session_intent'; update otp_sessions set expires_at=clock_timestamp()-interval '1 minute',reveal_expires_at=clock_timestamp()-interval '1 minute'");
      assert.equal((await api('request-otp')).body.status,'confirmation_pending');
      const view=async()=> (await api('restore-otp',{view_only:true})).body;
      assert.deepEqual(await view(),{status:'unchanged'});
      assert.equal(await grant(),'ok');
      assert.deepEqual(await view(),{status:'ready_primary'});
      assert.deepEqual(await view(),{status:'ready_primary'});
      await pg.exec("update orders set login_grant_binding='other'");
      assert.deepEqual(await view(),{status:'unchanged'});
      await pg.exec("update orders set login_grant_binding=device_bind_token_hash");
      assert.equal((await api('poll-otp')).body.status,'ready_primary');
      await resetTime();
      assert.equal((await api('request-otp')).body.status,'waiting');
      await allowScan();
      assert.equal(await claim(9),true);
      await allowScan();
      await pg.exec("update orders set login_grant_binding='other'");
      assert.equal(await claim(9),false);
      await pg.exec("update orders set login_grant_binding=device_bind_token_hash; update otp_sessions set expires_at=clock_timestamp()-interval '1 second'");
      assert.notEqual((await api('request-otp')).body.status,'waiting');
      assert.notEqual(await grant(),'ok');
      await pg.exec("rollback to savepoint grant_test");
    });
    await pg.exec('update account_assignments set released_at=now()');
    assert.equal((await diagnostic()).link_error,'order_mismatch');
  });
  await context.test('one-time Android correction before delivery, preserving binding and permanent lock for owner and customer',async t=>{
    const closure=await readFile(new URL('20261229170000_otp_closure.sql',migrations),'utf8');
    await pg.exec(closure.replace(/commit;\s*$/i,''));
    t.after(()=>pg.exec('rollback'));
    const sql=await readFile(new URL('20261231083000_android_viewing_platform.sql',migrations),'utf8');
    await pg.exec(sql.replace(/^begin;/i,'').replace(/commit;\s*$/i,''));
    const selfSql=await readFile(new URL('20261231091000_customer_android_correction.sql',migrations),'utf8');
    await pg.exec(selfSql.replace(/^begin;/i,'').replace(/commit;\s*$/i,''));
    const id=randomUUID(),physical='c'.repeat(64);
    await pg.query("insert into orders(id,order_number,product_name,service_type,payment_status,status,expires_at,device_bind_token_hash,locked_device_fingerprint_hash,registered_country_code,locked_os_name) values($1,'23','Crunchyroll','crunchyroll','paid','delivered',now()+interval '1 day',$2,$3,'SA','Linux')",[id,bindingHash,physical]);
    await pg.query("insert into account_assignments(order_id,email_account_id,assigned_at,profile_number,status) values($1,$2,now()-interval '1 day',3,'active')",[id,accountId]);
    const session={...proof,session_proof_hash:sessionProof({id,device_bind_token_hash:bindingHash},physical),country:'SA',observed_family:'linux'};
    const correct=async()=> (await pg.query("select correct_android_viewing_platform($1,'test-owner','Confirmed Android app before delivery') r",[id])).rows[0].r.status;
    assert.equal((await pg.query("select has_function_privilege('authenticated','correct_android_viewing_platform(uuid,text,text)','execute') ok")).rows[0].ok,false);
    assert.equal((await call('consent',id,{...session,consent_type:'vault'})).status,'ok');
    assert.equal((await call('verify_device',id,{...session,device_category:'linux',device_label:'Linux'})).status,'ok');
    const self=async (apply=true,os='android',binding=bindingHash,hash=session.session_proof_hash,country='SA')=>
      (await pg.query('select customer_correct_android_platform($1,$2,$3,$4,$5,$6,$7) r',[id,accountId,binding,hash,country,os,apply])).rows[0].r;
    assert.equal((await pg.query("select has_function_privilege('authenticated','customer_correct_android_platform(uuid,uuid,text,text,text,text,boolean)','execute') ok")).rows[0].ok,false);
    assert.equal(await self(false),'available');
    assert.equal(await self(true,'linux'),'check_android');
    assert.equal(await self(true,'android','different-browser'),'unavailable');
    assert.equal(await self(true,'android',bindingHash,'b'.repeat(64)),'unavailable');
    assert.equal(await self(true,'android',bindingHash,session.session_proof_hash,'FR'),'unavailable');
    assert.equal(await self(true,'windows'),'unavailable');
    await pg.exec('savepoint before_correct');
    await pg.query("update device_access_events set vault_opened_at=now()-interval '11 minutes' where order_id=$1",[id]);
    assert.equal(await self(),'unavailable');
    await pg.exec('rollback to before_correct');
    assert.equal(await self(),'corrected');
    assert.equal(await self(),'unavailable');
    assert.equal((await pg.query("select 1 from audit_logs where entity_id=$1 and actor_type='customer' and action='viewing_platform_corrected'",[id])).rows.length,1);
    await pg.exec('rollback to before_correct');
    assert.equal((await call('request',id,session)).status,'waiting');
    assert.equal(await self(),'unavailable');
    assert.equal(await correct(),'ineligible');
    await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal((await delivery(mail('Android'))).status,'blocked');
    await pg.exec('savepoint after_block');
    await pg.query("update device_access_events set otp_delivered_at=now() where order_id=$1 and decision='session_intent'",[id]);
    assert.equal(await self(),'unavailable');
    await pg.exec('rollback to after_block');
    assert.equal(await self(false,'linux'),'available');
    const oldCookie=headers.cookie;
    try{
      servedOrder=id;
      headers['user-agent']='Mozilla/5.0 (X11; Linux x86_64) Chrome/130';
      assert.equal((await api('correct-platform-otp',{confirm_android:true})).code,403);
      headers.cookie=bindingCookieName(id)+'='+portalToken;
      const blocked=(await api('poll-otp')).body;
      assert.equal(blocked.android_correction,'available');
      assert.equal(blocked.status,'blocked_device_mismatch');
      assert.equal((await api('correct-platform-otp',{confirm_android:false})).code,400);
      assert.equal((await api('correct-platform-otp',{confirm_android:true,device_category:'windows'})).code,400);
      const results=await Promise.all([api('correct-platform-otp',{confirm_android:true}),api('correct-platform-otp',{confirm_android:true})]);
      assert.deepEqual(results.map(r=>r.code).sort(),[200,409]);
      assert.deepEqual(results.find(r=>r.code===200).body,{status:'corrected'});
      assert.equal((await api('poll-otp')).body.android_correction,undefined);
    }finally{
      headers.cookie=oldCookie;delete headers['user-agent'];servedOrder=orderId;
    }
    assert.equal(await self(true,'linux'),'unavailable');
    const fixed=(await pg.query("select bound_stream_device_type,locked_os_name,device_bind_token_hash,otp_used,device_permanently_locked from orders where id=$1",[id])).rows[0];
    assert.deepEqual(fixed,{bound_stream_device_type:'android',locked_os_name:'Linux',device_bind_token_hash:bindingHash,otp_used:0,device_permanently_locked:true});
    assert.equal((await call('request',id,{...session,observed_family:'android'})).status,'waiting');
    await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal((await delivery(mail('Android'))).status,'approved');
    assert.equal(await self(),'unavailable');
    await pg.exec('rollback to after_block');
    await pg.exec("update otp_sessions set expires_at=now()-interval '1 second'");
    await pg.exec('savepoint immutable');
    await assert.rejects(pg.query("update orders set bound_stream_device_type='android',declared_device_category='android',bound_stream_device_name='Android' where id=$1",[id]),/STREAM_DEVICE_PERMANENTLY_LOCKED/);
    await pg.exec('rollback to immutable');
    await pg.query("update orders set otp_used=1 where id=$1",[id]);
    assert.equal(await correct(),'ineligible');
    await pg.exec('rollback to immutable');
    assert.equal(await correct(),'ok');
    assert.equal(await correct(),'ineligible');
    const {rows:[state]}=await pg.query('select device_permanently_locked,device_bind_token_hash,locked_device_fingerprint_hash,locked_os_name,bound_stream_device_type,declared_device_category from orders where id=$1',[id]);
    assert.deepEqual(state,{device_permanently_locked:true,device_bind_token_hash:bindingHash,locked_device_fingerprint_hash:physical,locked_os_name:'Linux',bound_stream_device_type:'android',declared_device_category:'android'});
    assert.equal((await pg.query("select 1 from audit_logs where entity_id=$1 and action='viewing_platform_corrected'",[id])).rows.length,1);
    assert.equal((await call('request',id,{...session,observed_family:'android'})).status,'waiting');
    await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal((await delivery(mail('Android'))).status,'approved');
    await assert.rejects(pg.query("update orders set bound_stream_device_type='apple' where id=$1",[id]),/STREAM_DEVICE_PERMANENTLY_LOCKED/);
  });
  await context.test('bound vault → locked declaration → receipt and display → healthy expiry → single-seat CMS and QR',async t=>{
    const sql=await readFile(new URL('20261229170000_otp_closure.sql',migrations),'utf8');
    await pg.exec(sql.replace(/commit;\s*$/i,''));
    t.after(()=>pg.exec('rollback'));
    await pg.exec("update orders set locked_device_fingerprint_hash=repeat('b',64); update account_assignments set profile_number=2");
    assert.equal((await api('vault-reveal',accept)).code,200);
    const device={device_category:'apple',device_label:'iPhone',normalized:'iPhone',final_confirmed:true};
    assert.equal((await api('verify-otp-device',{mode:'current',device_category:'linux',device_label:'Linux'})).code,400);
    assert.equal((await api('verify-otp-device',device)).body.status,'ok');
    assert.equal((await api('verify-otp-device',device)).code,409);
    assert.equal((await api('request-otp')).body.status,'waiting');
    await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal((await delivery(mail('iOS'))).status,'approved');
    const active=(await api('poll-otp')).body;
    assert.equal(active.otp_code,'004321');
    assert.ok(Date.parse(active.otp_expires_at)>Date.parse(active.otp_delivered_at));
    assert.equal((await api('status-otp')).body.otp_code,undefined);
    assert.equal((await api('status-otp')).body.status,'revealed');
    await pg.exec("savepoint before_mail; update device_access_events set observed_family='apple' where decision='session_intent'");
    const success=mailEvidence({kind:'login_confirmed',reported_device_os:'iOS',reported_location:'Riyadh, SA',
      received_at:new Date().toISOString(),messageId:randomUUID()});
    assert.equal((await delivery(success)).status,'login_confirmed');
    assert.equal((await api('status-otp')).body.status,'login_confirmed');
    const confirmed=(await pg.query("select closure_status,otp_expires_at from device_access_events where decision='session_intent'")).rows[0];
    assert.equal(confirmed.closure_status,'MATCH');
    assert.equal(Date.parse(active.otp_expires_at),confirmed.otp_expires_at.getTime());
    await pg.exec("rollback to before_mail");
    // Shorten the display deadline, then cross the boundary using the database clock.
    await pg.exec("update otp_sessions set reveal_expires_at=clock_timestamp()+interval '300 milliseconds',revealed_at=revealed_at");
    await new Promise(resolve=>setTimeout(resolve,350));
    assert.equal((await api('request-otp')).body.status,'confirmation_pending');
    await pg.exec("update email_accounts set imap_last_success_at=clock_timestamp()-interval '2 minutes'");
    assert.equal((await api('poll-otp')).body.status,'confirmation_pending');
    await pg.exec("update email_accounts set imap_last_success_at=clock_timestamp(),imap_fail_count=1");
    assert.equal((await api('poll-otp')).body.status,'confirmation_pending');
    await pg.exec("update email_accounts set imap_fail_count=0,health_checked_at=now()-interval '376 minutes'");
    assert.equal((await api('poll-otp')).body.status,'confirmation_pending');
    await pg.exec("update email_accounts set health_checked_at=now(); update orders set proof_verdict='CONFLICT'");
    assert.equal((await api('poll-otp')).body.status,'confirmation_conflict');
    await pg.exec("update orders set proof_verdict='UNVERIFIED'");
    for(const route of ['poll-otp','request-otp','status-otp']){
      const result=(await api(route,{reset_confirmed:true})).body;
      assert.equal(result.status,'code_confirmed_and_logged');
      assert.doesNotMatch(JSON.stringify(result),/004321|reset|quota|secret|password|session_proof_hash/);
    }
    assert.equal((await pg.query("select 1 from audit_logs where action='code_confirmed_and_logged'")).rows.length,1);
    const {orderReport,verificationCode,seatReport,reportChain}=await import('../lib/proof-report.js');
    const seat=(await pg.query('select * from proof_seats')).rows[0];
    const events=(await pg.query('select * from device_access_events')).rows;
    const intent=events.find(e=>e.decision==='session_intent');
    const chain=reportChain(seat,events);
    for(const key of ['vault_opened_at','declaration_locked_at','session_intent_at','otp_received_at','otp_delivered_at','otp_expires_at','imap_last_checked_at','confirmed_at'])
      assert.ok(chain[key],key);
    assert.throws(()=>reportChain(seat,events.map(e=>e===intent?{...e,vault_event_id:randomUUID()}:e)),/ORDER_SCOPE/);
    const {default:forge}=await import('node-forge');
    const keys=forge.pki.rsa.generateKeyPair(2048),cert=forge.pki.createCertificate();
    const name=[{name:'commonName',value:'TEST ONLY'}];
    cert.publicKey=keys.publicKey;cert.serialNumber='01';cert.setSubject(name);cert.setIssuer(name);
    cert.validity.notAfter=new Date(Date.now()+3600000);cert.sign(keys.privateKey,forge.md.sha256.create());
    const p12=forge.pkcs12.toPkcs12Asn1(keys.privateKey,[cert],'fixture',{algorithm:'3des'});
    for(const [key,value] of Object.entries({PROOF_P12_PASSWORD:'fixture',PROOF_P12_BASE64:forge.util.encode64(forge.asn1.toDer(p12).getBytes())})){
      const old=process.env[key];process.env[key]=value;
      t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old});
    }
    let saved;
    const db=async(path,options)=>{
      if(path==='audit_logs'){
        saved=JSON.parse(options.body);
        return Response.json({});
      }
      if(path.startsWith('proof_seats?'))return Response.json([seat]);
      if(path.startsWith('device_access_events?'))return Response.json(events);
      if(path.includes('signed_seat_report'))return Response.json(path.includes(saved.metadata.pdf_sha256)?[saved]:[]);
      return Response.json([]);
    };
    const res={status(code){this.code=code;return this},setHeader(){return this},json(body){this.body=body},send(bytes){this.bytes=bytes}};
    await orderReport(db,orderId,res,'a'.repeat(64));assert.equal(res.code,409);
    await orderReport(db,orderId,res,intent.session_proof_hash);
    assert.equal(res.code,200,JSON.stringify(res.body));
    assert.equal(saved.entity_id,orderId);
    const {report_sha256,pdf_sha256}=saved.metadata;
    assert.match(report_sha256,/^[a-f0-9]{64}$/);
    assert.equal(createHash('sha256').update(res.bytes).digest('hex'),pdf_sha256);
    for(const field of ['vault_opened_at','declaration_locked_at','session_intent_at','otp_delivered_at','otp_expires_at','code_confirmed_and_logged','report_sha256='+report_sha256,'/ByteRange','/adbe.pkcs7.detached'])
      assert.ok(res.bytes.includes(field),field);
    assert.doesNotMatch(res.bytes.toString('latin1'),/totp_secret|imap_app_password_enc|session_proof_hash/);
    const query=Object.fromEntries(new URL(verificationCode(orderId,report_sha256)).searchParams);
    await seatReport(db,{method:'GET',query:{...query,pdf_sha256}},res);
    assert.equal(res.body.file_verified,true);
    for(const change of [{order_id:randomUUID()},{sig:'forged'},{pdf_sha256:'0'.repeat(64)}]){
      await seatReport(db,{method:'GET',query:{...query,...change}},res);assert.equal(res.body.valid,false);
    }
    assert.equal((await pg.query("select manage_login_attempt($1,'owner','grant_login','manual review',null) r",[orderId])).rows[0].r.status,'ok');
    await resetTime();
    assert.equal((await api('request-otp')).body.status,'waiting');
    assert.equal((await pg.query("select 1 from audit_logs where action='login_grant_consumed'")).rows.length,1);
  });
  const stale=await api('vault-reveal',{...accept,consent_version:4});
  assert.equal(stale.code,403);
  assert.deepEqual(stale.body.otp_consent,policy);
  const vault=await api('vault-reveal',accept);
  assert.equal(vault.code,200,JSON.stringify(vault.body));
  assert.equal(vault.body.account_email,account.mailbox_alias);
  assert.equal((await api('verify-otp-device',{device_category:'apple',device_label:'iPhone',final_confirmed:true,normalized:'iPhone'})).body.status,'ok');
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
  await pg.exec("update orders set locked_device_fingerprint_hash=repeat('b',64)");
  for(const [device,location,status] of [['iOS','Paris, FR','blocked'],['Android','Riyadh, SA','blocked'],['iOS','Jeddah, SA','allowed_with_note']]){
    await pg.exec("update otp_sessions set expires_at=now()-interval '1 second'");
    await resetTime();await api('request-otp');
    const prior=(await api('poll-otp')).body;
    assert.equal((await delivery(mail(device,location))).status,status);
    if(status==='blocked'){
      const refused=(await api('poll-otp')).body;
      assert.equal(refused.status,device==='Android'?'blocked_device_mismatch':'blocked_country');
      if(device==='Android')assert.deepEqual(refused.device_comparison,{expected:'iphone',attempted:'android',corrected:false});
      else assert.equal(refused.device_comparison,undefined);
      assert.equal(refused.remaining,prior.remaining);
      assert.equal(refused.reset_login_used,undefined);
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
  const correlation=await pg.query("select metadata from audit_logs where action='session_correlation' and entity_id=$1 order by id desc limit 1",[orderId]);
  assert.ok(correlation.rows[0]?.metadata.linked_event_id);
  const login=await call('poll',orderId,proof);
  assert.equal(login.verified_crunchyroll_client,'iOS');
  assert.equal(seatStatus({...login,bound_stream_device_type:'apple'}).verified,true);
  assert.equal(login.sealed,undefined);
  assert.equal(login.status,'login_confirmed');
  assert.equal(login.reported_location,'Riyadh, SA');
  assert.equal(login.reported_device_os,'iPhone (iOS 18)');
  assert.equal((await api('submit-otp-reset')).code,410);
  const initial=(await api('request-otp',{reset_confirmed:true})).body;
  assert.equal(initial.status,'login_confirmed');
  assert.doesNotMatch(JSON.stringify(initial),/reset|grant|quota/);
  const admin=async operation=>(await pg.query("select manage_login_attempt($1,'owner',$2,'manual review',null) result",[orderId,operation])).rows[0].result.status;
  assert.equal(await admin('manual_logout'),'ok');
  assert.equal(await admin('manual_logout'),'already_recorded');
  assert.equal((await api('poll-otp')).body.status,'login_confirmed');
  assert.equal(await admin('grant_login'),'ok');
  assert.equal(await admin('grant_login'),'unavailable');
  assert.equal((await api('poll-otp')).body.status,'ready_primary');
  const extra=(await api('request-otp')).body;
  assert.equal(extra.status,'waiting');
  assert.equal((await api('request-otp')).body.window_started_at,extra.window_started_at);
  assert.equal((await delivery(mail('iOS'))).status,'approved');
  assert.equal((await api('poll-otp')).body.otp_code,'004321');
  assert.equal((await delivery(confirmed())).status,'login_confirmed');
  assert.equal((await api('poll-otp')).body.status,'login_confirmed');
  assert.equal((await api('request-otp',{reset_confirmed:true})).body.status,'login_confirmed');
  assert.equal((await pg.query("select * from audit_logs where action='login_grant_consumed'")).rows.length,1);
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
  assert.equal(publicOtp({...session,status:'login_confirmed_reset_available'}).status,'login_confirmed');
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
