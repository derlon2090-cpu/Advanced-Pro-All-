import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import crunchyroll from '../api/public/crunchyroll.js';
import inboundEmail from '../api/webhooks/email.js';
import { encryptPassword, encryptSensitivePayload } from '../lib/account-credentials.js';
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

test('verified customer selects and permanently retains a streaming screen', async context => {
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
  const account = { mailbox_alias:'screen@example.test', encrypted_connection:{ password:encryptPassword('seat-password') }, account_mode:'shared' };
  let requestNumber = 0;
  const officialFailures = new Set(), healthAlerts = [], healthEvents = [];

  context.mock.method(globalThis,'fetch',async (input, options) => {
    const url = new URL(input), table = url.pathname.split('/').at(-1);
    if (table === 'system_settings') return Response.json([]);
    if (table === 'take_public_rate_limit') return Response.json(true);
    if (table === 'email_accounts') return Response.json([{id:accountId,mailbox_alias:account.mailbox_alias}]);
    if (table === 'mail_delivery_logs') {
      if (options.method !== 'POST') return Response.json([...officialFailures].map(provider_message_id=>({provider_message_id})));
      const entry = JSON.parse(options.body);
      if (entry.category === 'crunchyroll_login_failed') officialFailures.add(entry.provider_message_id);
      return new Response(null,{status:201});
    }
    if (table === 'record_mail_security_event') {
      healthEvents.push(JSON.parse(options.body).p_event_type);
      return Response.json([{event_id:randomUUID()}]);
    }
    if (table === 'admin_notifications' && options.method === 'POST') {
      healthAlerts.push(JSON.parse(options.body));
      return new Response(null,{status:201});
    }
    if (['detect_unknown_crunchyroll_screen','inbound_verification_messages'].includes(table)) return Response.json([]);
    if (table === 'orders') {
      const { rows } = await pg.query('select * from orders where id=$1',[orderId]);
      return Response.json([{...rows[0], account_assignments:[{email_account_id:accountId,email_accounts:account}]}]);
    }
    if (table === 'account_assignments') return Response.json([{email_accounts:account}]);
    if (table === 'audit_logs') {
      if (options.method === 'POST') {
        const audit=JSON.parse(options.body);
        await pg.query('insert into audit_logs(store_id,actor_type,action,entity_type,entity_id,metadata) values($1,$2,$3,$4,$5,$6)',
          [audit.store_id||null,audit.actor_type,audit.action,audit.entity_type,audit.entity_id,audit.metadata]);
        return new Response(null,{status:201});
      }
      if (url.searchParams.get('action')?.startsWith('in.(')) return Response.json((await pg.query('select action,created_at from audit_logs where entity_id=$1 order by created_at desc,id desc limit 3',[orderId])).rows);
      const { rows } = await pg.query("select metadata from audit_logs where entity_id=$1 and action='crunchyroll_vault_consent' and created_at >= $2 order by created_at desc limit 1",
        [orderId,url.searchParams.get('created_at')?.slice(4)]);
      return Response.json(rows);
    }
    if (table === 'customer_evidence_logs') return Response.json((await pg.query(
      'select id from customer_evidence_logs where source_ref=$1',[url.searchParams.get('source_ref')?.slice(3)])).rows);
    if (table === 'record_customer_evidence') {
      const args=JSON.parse(options.body);
      const { rows }=await pg.query('select record_customer_evidence($1,$2,$3,$4,$5,$6,$7,$8,$9) id',
        [args.p_order_id,args.p_event_type,args.p_title,args.p_details,args.p_device_info,null,args.p_country,args.p_is_violation,args.p_source_ref]);
      return Response.json(rows[0].id);
    }
    if (table === 'service_reauth_sessions') {
      return Response.json((await pg.query('select * from service_reauth_sessions where order_id=$1 and closed_at is null order by started_at desc limit 1',[orderId])).rows);
    }
    if (table === 'crunchyroll_mailbox_messages') {
      if (options.method === 'POST') {
        const mail = JSON.parse(options.body);
        await pg.query('insert into crunchyroll_mailbox_messages(id,email_account_id,encrypted_payload,screen_category,screen_fingerprint,has_approval_action,screen_country_code) values($1,$2,$3,$4,$5,$6,$7)',
          [randomUUID(),mail.email_account_id,mail.encrypted_payload,mail.screen_category,mail.screen_fingerprint,mail.has_approval_action,mail.screen_country_code]);
        return new Response(null,{status:201});
      }
      return Response.json((await pg.query('select * from crunchyroll_mailbox_messages where received_at >= $1 and ($2::uuid is null or id = $2) order by received_at desc,id desc limit 20',
        [url.searchParams.get('received_at').slice(4),url.searchParams.get('id')?.slice(3) || null])).rows);
    }
    if (table === 'crunchyroll_seat') {
      const args = JSON.parse(options.body);
      const { rows } = await pg.query('select crunchyroll_seat($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) result',
        [args.p_action,args.p_order_id,args.p_account_id,args.p_token,args.p_binding_hash,args.p_category??null,
          args.p_name??null,args.p_fingerprint??null,args.p_message_id??null,args.p_owner_proof??null,args.p_browser??false]);
      return Response.json(rows[0].result);
    }
    if (table === 'consume_crunchyroll_approval_with_device') {
      const a = JSON.parse(options.body);
      const {rows} = await pg.query('select consume_crunchyroll_approval_with_device($1,$2,$3,$4,$5,$6,$7,$8,$9) result',
        [a.p_order_id,a.p_account_id,a.p_token,a.p_binding_hash,a.p_consent_text,a.p_category,a.p_name,a.p_select_device,a.p_choice]);
      return Response.json(rows[0].result);
    }
    if (table === 'consume_crunchyroll_approval_once') {
      const args = JSON.parse(options.body);
      const { rows } = await pg.query('select consume_crunchyroll_approval_once($1,$2,$3,$4,$5,$6,$7,$8) result',
        [args.p_order_id,args.p_account_id,args.p_token,args.p_binding_hash,args.p_consent_text,args.p_category??null,
          args.p_name??null,args.p_select_device??false]);
      return Response.json(rows[0].result);
    }
    if (table === 'crunchyroll_approval_window_v2') {
      const args=JSON.parse(options.body);
      const { rows }=await pg.query('select crunchyroll_approval_window_v2($1,$2,$3,$4,$5,$6,$7,$8) result',
        [args.p_action,args.p_order_id,args.p_account_id,args.p_token,args.p_binding_hash,args.p_country,args.p_message_id,args.p_reason]);
      return Response.json(rows[0].result);
    }
    if (table === 'execute_protected_tv_reset') {
      const args=JSON.parse(options.body);
      const { rows }=await pg.query('select execute_protected_tv_reset($1,$2,$3,$4,$5) result',
        [args.p_order_id,args.p_token,args.p_binding_hash,args.p_last4,args.p_detected_country]);
      return Response.json(rows[0].result);
    }
    if (table === 'check_order_verification_burst') return Response.json(0);
    assert.fail('Unexpected REST call: ' + url.pathname);
  });
  async function request(route, body = {}, requestHeaders = headers) {
    const response = {
      setHeader() { return this; },
      status(code) { this.code=code; return this; },
      json(value) { this.body=value; return this; },
      redirect(code, location) { this.code=code; this.location=location; return this; },
    };
    await crunchyroll({ method:['messages','window-status'].includes(route)?'GET':'POST', headers:{ ...requestHeaders, 'x-real-ip':'192.0.2.' + (++requestNumber) },
      query:{_route:route,token}, body:{token,...body} },response);
    return response;
  }
  async function sendMail(device, location='Riyadh, Saudi Arabia') {
    const id=randomUUID(), screen=parse(device,location);
    await pg.query('insert into crunchyroll_mailbox_messages(id,email_account_id,encrypted_payload,screen_category,screen_fingerprint,has_approval_action,screen_country_code) values($1,$2,$3,$4,$5,$6,$7)',
      [id,accountId,encryptSensitivePayload({screen,code:'654321',approvalUrl:'https://www.crunchyroll.com/activate?ticket=secret'}),screen.category,screen.fingerprint,!screen.browserBlocked,screen.countryCode]);
    return id;
  }
  function assertBlocked(response, code) {
    assert.equal(response.code,403);
    assert.equal(response.body.code,code);
    assert.doesNotMatch(JSON.stringify(response.body), /654321|ticket=secret|approvalUrl/);
  }
  const choice={order_number:'22',device_category:'tv',device_label:'غرفة المعيشة',device_mode:'other',accepted:true};
  assert.equal((await request('select-device',choice)).body.code,'VAULT_VERIFICATION_REQUIRED');
  await pg.query("insert into audit_logs(actor_type,action,entity_type,entity_id,metadata) values('customer','crunchyroll_vault_consent','order',$1,$2)",
    [orderId,{device_binding_hash:bindingHash}]);
  assert.equal((await request('start-reauth',{accepted:true,device_mode:'other'})).body.code,'SEAT_SELECTION_REQUIRED');
  assert.equal((await request('start-reauth',{accepted:true,device_mode:'trusted'})).code,400);
  assert.equal((await request('select-device',{...choice,accepted:false})).code,400);
  assert.equal((await request('select-device',{...choice,device_mode:'current'}, {...headers,'user-agent':'Mozilla/5.0 (Linux; Android 15)'})).body.code,'CURRENT_DEVICE_MISMATCH');
  await pg.exec('begin');
  await pg.query("update orders set order_number='000',locked_os_name='Windows 11' where id=$1",[orderId]);
  const current = {...choice,order_number:'000',device_category:'windows',device_label:'Windows 11 • Edge',device_mode:'current'};
  const edge = {...headers,'user-agent':'Mozilla/5.0 (Windows NT 10.0) Chrome/132.0 Edg/132.0'};
  assert.equal((await request('select-device',{...current,order_number:'999'},edge)).body.code,'ORDER_REFERENCE_CHANGED');
  assert.equal((await request('select-device',current,edge)).body.code,'OK');
  assert.equal((await pg.query('select crunchyroll_locked_device_type from orders where id=$1',[orderId])).rows[0].crunchyroll_locked_device_type,'current_device');
  const savedCurrent = (await pg.query('select bound_stream_device_name,crunchyroll_locked_device_label,bound_stream_device_fingerprint from orders where id=$1',[orderId])).rows[0];
  assert.equal(savedCurrent.bound_stream_device_name,'Windows 11');
  assert.equal(savedCurrent.crunchyroll_locked_device_label,'Windows 11');
  assert.equal(savedCurrent.bound_stream_device_fingerprint,null);
  await sendMail('Windows 11 App\nDevice ID: desktop-0001');
  const approvedCurrent = await request('messages');
  assert.equal(approvedCurrent.body.seat.name,'Windows 11 App');
  assert.match(approvedCurrent.body.seat.deviceId,/^[A-F0-9]{16}$/);
  assert.equal((await request('reset-screen',{phoneLast4:'4567'},edge)).body.ok,true);
  assert.equal((await request('start-reauth',{accepted:true,device_mode:'trusted'},edge)).body.code,'OK');
  await sendMail('Windows 11 App\nDevice ID: desktop-0002');
  assertBlocked(await request('messages'),'EXACT_SCREEN_MISMATCH');
  await sendMail('Windows 11 App\nDevice ID: desktop-0001');
  assert.equal((await request('messages')).body.seat.deviceId,approvedCurrent.body.seat.deviceId);
  await pg.exec('rollback');
  await pg.query("update orders set order_number='manual:000',reference_id='22' where id=$1",[orderId]);
  const selected=await request('select-device',choice);
  assert.equal(selected.code,200);
  assert.equal(Date.parse(selected.body.expiresAt)-Date.parse(selected.body.consumedAt),600_000);
  assert.equal(selected.body.account_password,undefined);
  assert.equal(selected.body.account_email,undefined);
  assert.equal(selected.body.seat.category,'tv');
  const selectedAgain = await request('select-device',choice);
  assert.equal(selectedAgain.body.code,'OK');
  assert.equal(selectedAgain.body.resumed,true);
  assert.equal(selectedAgain.body.expiresAt,selected.body.expiresAt);
  assert.equal((await request('reset-screen',{phoneLast4:'4567'},
    {...headers,'x-vercel-ip-country':'SA'})).body.code,'RESET_DEVICE_UNVERIFIED');

  for (const device of ['Android App','iPhone 15 Pro']) {
    await sendMail(device);
    assertBlocked(await request('messages'),'STREAM_DEVICE_CATEGORY_MISMATCH');
  }
  await sendMail('Samsung Tizen TV','Riyadh');
  assert.equal((await request('messages')).body.featured, null);
  assert.equal((await pg.query('select bound_stream_device_fingerprint from orders where id=$1',[orderId])).rows[0].bound_stream_device_fingerprint, null);
  const html = '<table><tr><th>Device:</th><td>Samsung Tizen TV</td></tr><tr><th>Location:</th><td>Riyadh, Saudi Arabia</td></tr></table>' +
    '<p>Verification code: 654321</p><a href="https://www.crunchyroll.com/verify?ticket=secret">Verify</a>';
  const rawMail = ['From: mail@crunchyroll.com','Subject: Verify your new login','Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64','',Buffer.from(html).toString('base64')].join('\r\n');
  const delivery = { status(code) { this.code=code; return this; }, json() { return this; } };
  await inboundEmail({method:'POST',headers:{authorization:'Bearer test-inbound'},body:{
    from:'mail@crunchyroll.com',to:account.mailbox_alias,subject:mailSubject,textBody:rawMail,messageId:'test-mail-1',
  }},delivery);
  assert.equal(delivery.code,202);
  assert.deepEqual(healthEvents,[]);
  const firstApproved = await request('messages');
  assert.equal(firstApproved.body.featured.code,'654321');
  const initialIdentity=(await pg.query('select bound_stream_device_name,bound_stream_device_fingerprint from orders where id=$1',[orderId])).rows[0];
  assert.equal(initialIdentity.bound_stream_device_name,'Samsung Tizen TV');
  assert.equal(initialIdentity.bound_stream_device_fingerprint,parse('Samsung Tizen TV').fingerprint);
  assert.equal(firstApproved.body.featured.canOpen,true);
  assert.doesNotMatch(JSON.stringify(firstApproved.body), /ticket=secret/);
  assert.equal((await request('window-status')).body.status,'arrived');
  const foreignMail=await sendMail('Samsung Tizen TV','Dallas, United States');
  const foreignBlocked=await request('messages');
  assert.equal(foreignBlocked.code,200);
  assert.equal(foreignBlocked.body.messages[0].id,firstApproved.body.messages[0].id);
  assert.equal(foreignBlocked.body.blocked_mismatch_alert.eventId,foreignMail);
  assert.equal((await pg.query("select count(*)::int n from customer_evidence_logs where event_type='CRUNCHYROLL_GEO_MISMATCH'")).rows[0].n,1);
  assert.equal((await request('start-reauth',{accepted:true,device_mode:'other'})).body.resumed,true);
  assert.equal((await request('start-reauth',{accepted:true,device_mode:'trusted'})).body.resumed,true);
  await sendMail('Samsung Tizen TV');
  assert.equal((await request('messages')).body.messages[0].id,firstApproved.body.messages[0].id);
  await sendMail('LG WebOS TV');
  assert.equal((await request('messages')).body.blocked_mismatch_alert?.reason,'device');
  assert.equal((await request('messages')).body.blocked_mismatch_alert?.reason,'device');
  const attempt=await sendMail('iPhone 15 Pro');
  const rejected=await request('messages');
  assert.equal(rejected.code,200);
  assert.equal(rejected.body.featured.code,'654321');
  assert.equal(rejected.body.blocked_mismatch_alert.matchedLocation,'SA');
  assert.equal(rejected.body.blocked_mismatch_alert.approvedDevice,'Samsung Tizen TV');
  assert.equal((await request('swap-screen',{attempt_id:attempt,owner_proof:'4567'})).body.code,'STREAM_DEVICE_PERMANENTLY_LOCKED');
  await sendMail('LG WebOS TV');
  assert.equal((await request('messages')).body.blocked_mismatch_alert?.reason,'device');

  const { rows: evidence }=await pg.query('select event_type,is_violation from customer_evidence_logs order by id');
  assert.equal(evidence.filter(row=>row.event_type==='SEAT_DEVICE_SELECTED').length,1);
  assert.equal(evidence.filter(row=>row.event_type==='STREAM_SCREEN_BOUND').length,1);
  assert.equal(evidence.filter(row=>row.event_type==='EXACT_SCREEN_MISMATCH'&&row.is_violation).length,3);
  assert.equal(evidence.filter(row=>row.event_type==='STREAM_SCREEN_SWAPPED').length,0);
  assert.equal((await pg.query("select count(*)::int n from admin_notifications where category='security'")).rows[0].n,1);

  for (const category of ['tv','android','console']) {
    const id=randomUUID();
    await pg.query(`insert into orders(id,order_number,payment_status,status,bound_stream_device_type,bound_stream_device_fingerprint)
      values($1,$2,'paid','delivered',$3,$4)`,[id,category,category,category]);
    await pg.query('insert into account_assignments values($1,$2,null)',[id,accountId]);
  }
  await pg.query("select detect_unknown_crunchyroll_screen($1,'unknown','Unknown TV','message-id')",[accountId]);
  await pg.query("select detect_unknown_crunchyroll_screen($1,'unknown','Unknown TV','message-id')",[accountId]);
  assert.equal((await pg.query("select count(*)::int n from admin_notifications where severity='critical' and entity_type='email_account'")).rows[0].n,1);
  const resetHeaders={...headers,'x-vercel-ip-country':'SA'};
  const linkMail = firstApproved.body.messages[0].id;
  const proxyHeaders = judgment => {
    const assertion = Date.now() + '.SA.' + judgment;
    return { ...headers, 'x-vercel-ip-country':'FR', 'x-advpro-geo-assertion':assertion,
      'x-advpro-geo-signature':createHmac('sha256','test-geo-secret').update(headers.host + '\n' + assertion).digest('hex') };
  };
  assert.equal((await request('messages',{},proxyHeaders('verified'))).body.messages[0].id,linkMail);
  assert.equal((await request('messages',{},proxyHeaders('vpn'))).code,403);
  assert.equal((await request('messages',{},{...headers,'x-vercel-ip-country':'FR','cf-ipcountry':'SA','x-forwarded-for':'198.51.100.12'})).code,403);
  assert.equal((await request('open-approval',{messageId:linkMail},{...headers,'x-vercel-ip-country':'US'})).body.code,'RESET_COUNTRY_MISMATCH');
  const redirect = await request('open-approval',{messageId:linkMail},resetHeaders);
  assert.equal(redirect.code,302);
  assert.equal(redirect.location,'https://www.crunchyroll.com/verify?ticket=secret');
  assert.equal(redirect.body,undefined);
  const confirmed = await pg.query("select metadata from audit_logs where action='approval_confirmed' and entity_id=$1",[orderId]);
  assert.equal(confirmed.rows[0]?.metadata.scope,'official_link_opened');
  assert.equal((await request('open-approval',{messageId:linkMail},resetHeaders)).body.code,'WINDOW_ALREADY_OPENED');
  assert.equal((await request('window-status')).body.status,'link_opened');
  assert.equal((await request('reset-screen',{phoneLast4:'0000'},resetHeaders)).body.code,'RESET_PHONE_INVALID');
  assert.equal((await request('reset-screen',{phoneLast4:'4567'},{...headers,'x-vercel-ip-country':'US'})).body.code,'RESET_COUNTRY_MISMATCH');
  await pg.query("update email_accounts set integrity_status='review_required' where id=$1",[accountId]);
  assert.equal((await request('reset-screen',{phoneLast4:'4567'},resetHeaders)).body.code,'ACCOUNT_UNHEALTHY');
  await pg.query("update email_accounts set integrity_status='healthy' where id=$1",[accountId]);
  const resets = await Promise.all([request('reset-screen',{phoneLast4:'4567'},resetHeaders),
    request('reset-screen',{phoneLast4:'4567'},resetHeaders)]);
  assert.equal(resets.filter(result=>result.body.ok).length,1);
  assert.equal(resets.filter(result=>result.body.code==='RESET_USED').length,1);
  const { rows:[resetOrder] }=await pg.query('select tv_reset_count,crunchyroll_approval_count,bound_stream_device_type,bound_stream_device_name,bound_stream_device_fingerprint from orders where id=$1',[orderId]);
  assert.deepEqual(resetOrder,{tv_reset_count:1,crunchyroll_approval_count:0,bound_stream_device_type:'tv',
    ...initialIdentity});
  const reopened=await request('start-reauth',{accepted:true,device_mode:'trusted'});
  assert.equal(reopened.body.code,'OK');
  assert.equal(reopened.body.resumed,undefined);
  await sendMail('LG WebOS TV');
  const wrongDeviceAfterReset=await request('messages');
  assertBlocked(wrongDeviceAfterReset,'EXACT_SCREEN_MISMATCH');
  assert.equal(wrongDeviceAfterReset.body.blocked_mismatch_alert.matchedLocation,'SA');
  const sameDeviceMail=await sendMail('Samsung Tizen TV');
  const secondApproved=await request('messages');
  assert.equal(secondApproved.body.featured.code,'654321');
  assert.equal((await request('open-approval',{messageId:sameDeviceMail},resetHeaders)).code,302);
  assert.equal((await request('start-reauth',{accepted:true,device_mode:'trusted'})).body.resumed,true);
  assert.equal((await request('reset-screen',{phoneLast4:'4567'},resetHeaders)).body.code,'RESET_USED');
  const { rows:[finalOrder] }=await pg.query('select tv_reset_count,crunchyroll_approval_count,bound_stream_device_name,bound_stream_device_fingerprint from orders where id=$1',[orderId]);
  assert.deepEqual(finalOrder,{tv_reset_count:1,crunchyroll_approval_count:1,...initialIdentity});
  const refused = await request('reopen-window',{},resetHeaders);
  assert.equal(refused.code,403);
  assert.equal(refused.body.code,'WINDOW_REOPEN_LOCKED');
  const { rows: [grants] } = await pg.query("select has_function_privilege('anon','crunchyroll_approval_window(text,uuid,uuid,text,text,text,uuid,text)','EXECUTE') as anon, has_function_privilege('service_role','crunchyroll_approval_window(text,uuid,uuid,text,text,text,uuid,text)','EXECUTE') as service");
  assert.deepEqual(grants,{anon:false,service:true});
  const expire = async ({ matched = false, secondsAgo = 120 } = {}) => {
    const from = new Date(Date.now() - (secondsAgo + 600) * 1000).toISOString();
    const to = new Date(Date.now() - secondsAgo * 1000).toISOString();
    await pg.query('delete from crunchyroll_mailbox_messages');
    await pg.query('delete from audit_logs where action = $1',['crunchyroll_approval_link_opened']);
    await pg.query('delete from service_reauth_sessions where order_id=$1',[orderId]);
    await pg.query('insert into service_reauth_sessions(order_id,email_account_id,service_type,started_at,expires_at) values($1,$2,$3,$4,$5)',[orderId,accountId,'crunchyroll',from,to]);
    await pg.query('update orders set crunchyroll_approval_consumed_at=$2 where id=$1',[orderId,from]);
    const message = await sendMail('Samsung Tizen TV', matched ? 'Riyadh, Saudi Arabia' : 'Dallas, United States');
    await pg.query('update crunchyroll_mailbox_messages set received_at=$2 where id=$1',[message,new Date(Date.parse(from)+1000).toISOString()]);
  };
  await pg.query('update orders set reopen_locked=false where id=$1',[orderId]);
  await expire({ secondsAgo: 20 });
  assert.equal((await request('window-status')).body.status,'expired_empty');
  assert.equal((await request('reopen-window',{},resetHeaders)).body.code,'WINDOW_COOLDOWN');
  await expire();
  assert.equal((await request('reopen-window',{},{...headers,'x-vercel-ip-country':'US'})).body.code,'RESET_COUNTRY_MISMATCH');
  const simultaneous = await Promise.all([
    request('reopen-window',{},resetHeaders), request('reopen-window',{},resetHeaders),
  ]);
  const recovery = simultaneous.find(result => result.code === 200);
  assert.equal(simultaneous.filter(result => result.code === 200).length,1);
  assert.equal(recovery.body.status,'waiting');
  assert.equal(recovery.body.emptyRemaining,1);
  assert.equal(Date.parse(recovery.body.expiresAt)-Date.parse(recovery.body.startedAt),600000);
  assert.equal((await request('reopen-window',{},resetHeaders)).body.code,'WINDOW_NOT_ELIGIBLE');
  await expire();
  assert.equal((await request('reopen-window',{},resetHeaders)).body.emptyRemaining,0);
  await expire();
  assert.equal((await request('window-status')).body.status,'exhausted');
  const { rows: [admin] } = await pg.query("select crunchyroll_approval_window('admin_grant',$1,p_reason=>'طلب دعم') result",[orderId]);
  assert.equal(admin.result.code,'OK');
  assert.equal((await request('reopen-window',{},resetHeaders)).body.status,'waiting');

  await expire({ matched:true, secondsAgo:65 });
  const { rows:[lateMail] } = await pg.query('select id from crunchyroll_mailbox_messages limit 1');
  await pg.query("update crunchyroll_mailbox_messages set received_at=now()-interval '10 seconds' where id=$1",[lateMail.id]);
  const caught = await request('reopen-window',{},resetHeaders);
  assert.equal(caught.body.status,'arrived',JSON.stringify(caught.body));
  assert.equal(caught.body.matchedMessageId,lateMail.id);
  const { rows:[locked] } = await pg.query('select reopen_locked,empty_reopen_count from orders where id=$1',[orderId]);
  assert.deepEqual(locked,{reopen_locked:true,empty_reopen_count:0});
  assert.equal((await request('reopen-window',{},resetHeaders)).code,403);

  await expire({ matched: true });
  assert.equal((await request('window-status')).body.status,'expired_locked');
  assert.equal((await request('reopen-window',{},resetHeaders)).code,403);
  const { rows: [blockedAdmin] } = await pg.query("select crunchyroll_approval_window('admin_grant',$1,p_reason=>'طلب دعم') result",[orderId]);
  assert.equal(blockedAdmin.result.code,'WINDOW_REOPEN_LOCKED');

  for (const [messageId, from] of [['health-1','mail@crunchyroll.com'],['health-1','mail@crunchyroll.com'],
    ['untrusted-1','mail@notcrunchyroll.com'],['health-2','mail@crunchyroll.com'],['health-3','mail@crunchyroll.com']]) {
    await inboundEmail({method:'POST',headers:{authorization:'Bearer test-inbound'},body:{
      messageId,from,to:account.mailbox_alias,subject:'Crunchyroll sign-in attempt failed',textBody:'The sign-in failed.',
    }},delivery);
    assert.equal(delivery.code,202);
  }
  assert.deepEqual(healthEvents,['repeated_login_failure']);
  assert.equal(healthAlerts[0]?.entity_id,accountId);

  for (const category of ['windows','linux','chromeos','other']) {
    const extraOrder=randomUUID(), extraAccount=randomUUID();
    await pg.query("insert into email_accounts(id,service_type,account_mode,max_slots,is_active) values($1,'crunchyroll','shared',4,true)",[extraAccount]);
    await pg.query(`insert into orders(id,order_number,service_type,payment_status,status,tracking_token,acknowledged_at,
      expires_at,device_bind_token_hash) values($1,$2,'crunchyroll','paid','delivered',$3,now(),now()+interval '30 days',$4)`,
      [extraOrder,category,'extra-token',bindingHash]);
    await pg.query('insert into account_assignments values($1,$2,null)',[extraOrder,extraAccount]);
    const { rows:[result] }=await pg.query('select crunchyroll_seat($1,$2,$3,$4,$5,$6,$7) result',
      ['select',extraOrder,extraAccount,'extra-token',bindingHash,category,category]);
    assert.equal(result.result.code,'OK');
    assert.equal(result.result.seat.category,category);
  }
  for (let attempt=1;attempt<=5;attempt++) {
    const { rows:[{result}] } = await pg.query('select verify_crunchyroll_vault_last4($1,$2) result',[orderId,'0000']);
    assert.equal(result.status,attempt===5?'locked':'invalid');
    if (attempt===5) assert.equal(result.retry_after,300);
  }
});
