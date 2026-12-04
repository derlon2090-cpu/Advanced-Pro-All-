import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import crunchyroll from '../api/public/crunchyroll.js';
import inboundEmail from '../api/webhooks/email.js';
import { encryptPassword, encryptSensitivePayload } from '../lib/account-credentials.js';
import { bindingCookieName } from '../lib/device-binding.js';
import { parseCrunchyrollScreen } from '../lib/crunchyroll-seat.js';
import { allowScopedRate } from '../lib/fair-rate-limit.js';

test('shared NAT keeps separate order sessions while enforcing a global abuse ceiling', () => {
  const buckets=new Map(), request=(token,anchor)=>({headers:{'x-real-ip':'192.0.2.9','x-device-bind-anchor':anchor},body:{token}});
  assert.equal(allowScopedRate(buckets,request('order-a','session-a'),{scope:'approval',limit:1,globalLimit:3}),true);
  assert.equal(allowScopedRate(buckets,request('order-a','session-a'),{scope:'approval',limit:1,globalLimit:3}),false);
  assert.equal(allowScopedRate(buckets,request('order-b','session-b'),{scope:'approval',limit:1,globalLimit:3}),true);
  assert.equal(allowScopedRate(buckets,request('order-c','session-c'),{scope:'approval',limit:1,globalLimit:3}),true);
  assert.equal(allowScopedRate(buckets,request('order-d','session-d'),{scope:'approval',limit:1,globalLimit:3}),false);
});

const mailSubject = 'Verify your new login';
const parse = (device, location = 'Riyadh, Saudi Arabia') =>
  parseCrunchyrollScreen(mailSubject, 'Device: ' + device + '\nLocation: ' + location);

test('uses labeled device and location fields, normalizes them and rejects incomplete identity', () => {
  const samsung = parse('Samsung Tizen TV');
  assert.equal(samsung.category, 'tv');
  assert.equal(samsung.fingerprint, parse('SAMSUNG TIZEN TV', 'Riyadh Saudi Arabia').fingerprint);
  assert.notEqual(samsung.fingerprint, parse('LG WebOS TV').fingerprint);
  assert.notEqual(samsung.fingerprint, parse('Samsung Tizen TV', 'Jeddah').fingerprint);
  assert.equal(parse('Apple TV').category, 'apple');
  assert.equal(parse('Android TV').category, 'tv');
  assert.equal(parse('PlayStation 5').category, 'console');
  assert.equal(parse('Windows Chrome').browserBlocked, true);
  assert.equal(parseCrunchyrollScreen(mailSubject, 'Device: Samsung Tizen TV').fingerprint, null);
  assert.equal(parseCrunchyrollScreen('New login', 'Device: Samsung Tizen TV\nLocation: Riyadh').approval, false);
});

test('verified customer locks a streaming screen and resets only that screen with persistent evidence', async context => {
  const pg = new PGlite();
  context.after(() => pg.close());
  await pg.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create table customers(id uuid primary key, name text, email text);
    create table orders(id uuid primary key, store_id uuid, customer_id uuid, order_number text, product_name text, service_type text, payment_status text,
      status text, tracking_token text, acknowledged_at timestamptz, expires_at timestamptz, cooldown_until timestamptz,
      device_bind_token_hash text, customer_phone text, customer_email text,
      locked_device_name text, locked_os_name text, locked_browser_family text,
      updated_at timestamptz default now());
    create table email_accounts(id uuid primary key, service_type text, account_mode text, max_slots integer,
      is_active boolean, archived_at timestamptz);
    create table account_assignments(order_id uuid primary key, email_account_id uuid, released_at timestamptz);
    create table service_reauth_sessions(id uuid primary key default gen_random_uuid(), order_id uuid, email_account_id uuid,
      service_type text, started_at timestamptz, expires_at timestamptz, closed_at timestamptz);
    create table crunchyroll_mailbox_messages(id uuid primary key, email_account_id uuid,
      received_at timestamptz default clock_timestamp(), expires_at timestamptz default now()+interval '1 hour', encrypted_payload jsonb);
    create table admin_notifications(dedupe_key text primary key, category text, severity text, title text, message text,
      source text, entity_type text, entity_id uuid, action_tab text, action_ref_id text,
      is_read boolean default false, read_at timestamptz, updated_at timestamptz);
    create table audit_logs(id bigint generated always as identity, store_id uuid, actor_type text, action text,
      entity_type text, entity_id uuid, metadata jsonb, created_at timestamptz default now());
    create table phone_test_locks(order_id uuid primary key, failures integer default 0, locked_until timestamptz);
    create function verify_order_phone_last4(p_order_id uuid,p_last4 text) returns jsonb
      language plpgsql as $$
    declare v_phone text; v_lock phone_test_locks%rowtype; v_failures integer;
    begin
      select customer_phone into v_phone from orders where id=p_order_id;
      insert into phone_test_locks(order_id) values(p_order_id) on conflict do nothing;
      select * into v_lock from phone_test_locks where order_id=p_order_id for update;
      if v_lock.locked_until>clock_timestamp() then return jsonb_build_object('status','locked'); end if;
      if right(v_phone,4)=p_last4 then
        update phone_test_locks set failures=0,locked_until=null where order_id=p_order_id;
        return jsonb_build_object('status','verified');
      end if;
      v_failures:=v_lock.failures+1;
      update phone_test_locks set failures=v_failures,
        locked_until=case when v_failures>=5 then clock_timestamp()+interval '30 minutes' end
        where order_id=p_order_id;
      return jsonb_build_object('status',case when v_failures>=5 then 'locked' else 'invalid' end,
        'attempts_remaining',greatest(0,5-v_failures));
    end $$;
  `);
  const migrations = new URL('../supabase/migrations/', import.meta.url);
  const evidenceMigration = await readFile(new URL('037_customer_evidence_and_deep_hardening.sql', migrations), 'utf8');
  await pg.exec(evidenceMigration.slice(0, evidenceMigration.indexOf('create or replace function public.capture_device_evidence')));
  await pg.exec(await readFile(new URL('20261129000300_crunchyroll_seat_lock.sql', migrations), 'utf8'));
  await pg.exec(await readFile(new URL('20261202020000_crunchyroll_approval_once.sql', migrations), 'utf8'));
  await pg.exec(await readFile(new URL('20261203010000_crunchyroll_approval_ten_minutes.sql', migrations), 'utf8'));
  await pg.exec(await readFile(new URL('20261203040000_crunchyroll_fair_approval_recovery.sql', migrations), 'utf8'));
  await pg.exec(await readFile(new URL('20261203050000_crunchyroll_tv_self_reset.sql', migrations), 'utf8'));
  await pg.exec(await readFile(new URL('20261203060000_crunchyroll_tv_reset_guard_and_admin_grant.sql', migrations), 'utf8'));
  await pg.exec(await readFile(new URL('20261203070000_crunchyroll_tv_reset_explicit_approval.sql', migrations), 'utf8'));
  await pg.exec(await readFile(new URL('20261204000000_crunchyroll_tv_reset_zero_message_recovery.sql', migrations), 'utf8'));
  await pg.exec(await readFile(new URL('20261204010000_crunchyroll_permanent_viewing_device.sql', migrations), 'utf8'));
  const previousEnv = {};
  for (const [key,value] of Object.entries({ SUPABASE_URL:'https://seat-test.invalid', SUPABASE_SERVICE_ROLE_KEY:'test-key',
    CREDENTIALS_ENCRYPTION_KEY:'test-credentials', INBOUND_EMAIL_SECRET:'test-inbound' })) {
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
  const headers = { host:'anime.advpro.app', 'x-device-bind-anchor':portalToken, cookie:bindingCookieName(orderId)+'='+portalToken };
  await pg.query("insert into email_accounts values($1,'crunchyroll','shared',4,true,null)", [accountId]);
  await pg.query(`insert into orders(id,order_number,product_name,service_type,payment_status,status,tracking_token,acknowledged_at,
    expires_at,device_bind_token_hash,customer_phone) values($1,'22','Crunchyroll','crunchyroll','paid','delivered',$2,now(),now()+interval '30 days',$3,'0501234567')`,
    [orderId,token,bindingHash]);
  await pg.query('insert into account_assignments values($1,$2,null)', [orderId,accountId]);
  const account = { mailbox_alias:'screen@example.test', encrypted_connection:{ password:encryptPassword('seat-password') }, account_mode:'shared' };
  let requestNumber = 0;

  context.mock.method(globalThis,'fetch',async (input, options) => {
    const url = new URL(input), table = url.pathname.split('/').at(-1);
    if (table === 'system_settings') return Response.json([]);
    if (table === 'email_accounts') return Response.json([{id:accountId,mailbox_alias:account.mailbox_alias}]);
    if (['mail_delivery_logs','detect_unknown_crunchyroll_screen','record_mail_security_event'].includes(table)) return Response.json([]);
    if (table === 'inbound_verification_messages') return new Response(null,{status:201});
    if (table === 'orders') {
      const { rows } = await pg.query('select * from orders where id=$1',[orderId]);
      return Response.json([{...rows[0], account_assignments:[{email_account_id:accountId,email_accounts:account}]}]);
    }
    if (table === 'account_assignments') return Response.json([{email_accounts:account}]);
    if (table === 'audit_logs') {
      const { rows } = await pg.query("select metadata from audit_logs where entity_id=$1 and action='crunchyroll_vault_consent' and created_at >= $2 order by created_at desc limit 1",
        [orderId,url.searchParams.get('created_at')?.slice(4)]);
      return Response.json(rows);
    }
    if (table === 'service_reauth_sessions') {
      return Response.json((await pg.query('select * from service_reauth_sessions where order_id=$1 and closed_at is null order by started_at desc limit 1',[orderId])).rows);
    }
    if (table === 'crunchyroll_mailbox_messages') {
      if (options.method === 'POST') {
        const { email_account_id, encrypted_payload, screen_category, screen_fingerprint, has_approval_action } = JSON.parse(options.body);
        await pg.query('insert into crunchyroll_mailbox_messages(id,email_account_id,encrypted_payload,screen_category,screen_fingerprint,has_approval_action) values($1,$2,$3,$4,$5,$6)',
          [randomUUID(),email_account_id,encrypted_payload,screen_category,screen_fingerprint,has_approval_action]);
        return new Response(null,{status:201});
      }
      return Response.json((await pg.query('select * from crunchyroll_mailbox_messages where received_at >= $1 order by received_at desc,id desc limit 20',
        [url.searchParams.get('received_at').slice(4)])).rows);
    }
    if (table === 'crunchyroll_seat') {
      const args = JSON.parse(options.body);
      const { rows } = await pg.query('select crunchyroll_seat($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) result',
        [args.p_action,args.p_order_id,args.p_account_id,args.p_token,args.p_binding_hash,args.p_category??null,
          args.p_name??null,args.p_fingerprint??null,args.p_message_id??null,args.p_owner_proof??null,args.p_browser??false]);
      return Response.json(rows[0].result);
    }
    if (table === 'consume_crunchyroll_approval_once') {
      const args = JSON.parse(options.body);
      const { rows } = await pg.query('select consume_crunchyroll_approval_once($1,$2,$3,$4,$5,$6,$7,$8) result',
        [args.p_order_id,args.p_account_id,args.p_token,args.p_binding_hash,args.p_consent_text,args.p_category??null,
          args.p_name??null,args.p_select_device??false]);
      return Response.json(rows[0].result);
    }
    if (table === 'consume_crunchyroll_approval_with_device') {
      const args=JSON.parse(options.body);
      const { rows }=await pg.query('select consume_crunchyroll_approval_with_device($1,$2,$3,$4,$5,$6,$7,$8,$9) result',
        [args.p_order_id,args.p_account_id,args.p_token,args.p_binding_hash,args.p_consent_text,
          args.p_category??null,args.p_name??null,args.p_select_device??false,args.p_choice??null]);
      return Response.json(rows[0].result);
    }
    if (table === 'record_crunchyroll_locked_device_mail') {
      const args=JSON.parse(options.body);
      const { rows }=await pg.query('select record_crunchyroll_locked_device_mail($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) result',
        [args.p_order_id,args.p_account_id,args.p_token,args.p_binding_hash,args.p_message_id,
          args.p_category,args.p_fingerprint,args.p_name,args.p_os??null,args.p_app??null,args.p_location??null]);
      return Response.json(rows[0].result);
    }
    if (table === 'audit_crunchyroll_reset_rejection') {
      const args=JSON.parse(options.body);
      const { rows }=await pg.query('select audit_crunchyroll_reset_rejection($1,$2,$3,$4,$5) result',
        [args.p_order_id,args.p_account_id,args.p_token,args.p_binding_hash,args.p_message_id]);
      return Response.json(rows[0].result);
    }
    if (table === 'consume_crunchyroll_tv_reset_approval') {
      const args = JSON.parse(options.body);
      const { rows } = await pg.query('select consume_crunchyroll_tv_reset_approval($1,$2,$3,$4,$5) result',
        [args.p_order_id,args.p_account_id,args.p_token,args.p_binding_hash,args.p_consent_text]);
      return Response.json(rows[0].result);
    }
    if (table === 'crunchyroll_approval_recovery') {
      const args=JSON.parse(options.body);
      const { rows }=await pg.query('select crunchyroll_approval_recovery($1,$2,$3,$4,$5) result',
        [args.p_order_id,args.p_account_id,args.p_token,args.p_binding_hash,args.p_recover??false]);
      return Response.json(rows[0].result);
    }
    if (table === 'crunchyroll_tv_reset_recovery') {
      const args=JSON.parse(options.body);
      const { rows }=await pg.query('select crunchyroll_tv_reset_recovery($1,$2,$3,$4,$5) result',
        [args.p_order_id,args.p_account_id,args.p_token,args.p_binding_hash,args.p_recover??false]);
      return Response.json(rows[0].result);
    }
    if (table === 'crunchyroll_tv_self_reset') {
      const args=JSON.parse(options.body);
      const { rows }=await pg.query('select crunchyroll_tv_self_reset($1,$2,$3,$4,$5,$6) result',
        [args.p_order_id,args.p_account_id,args.p_token,args.p_binding_hash,args.p_last4,args.p_consent_text]);
      return Response.json(rows[0].result);
    }
    if (table === 'crunchyroll_tv_reset_screen_check') {
      const args=JSON.parse(options.body);
      const { rows }=await pg.query('select crunchyroll_tv_reset_screen_check($1,$2,$3,$4,$5,$6,$7,$8) result',
        [args.p_order_id,args.p_account_id,args.p_token,args.p_binding_hash,args.p_message_id,
          args.p_fingerprint,args.p_name,args.p_category]);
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
    };
    await crunchyroll({ method:['messages','recovery-status'].includes(route)?'GET':'POST', headers:{ ...requestHeaders, 'x-real-ip':'192.0.2.' + (++requestNumber) },
      query:{_route:route,token}, body:{token,...body} },response);
    return response;
  }
  async function sendMail(device,location) {
    const id=randomUUID(), screen=parse(device,location);
    await pg.query('insert into crunchyroll_mailbox_messages(id,email_account_id,encrypted_payload,screen_category,screen_fingerprint,has_approval_action) values($1,$2,$3,$4,$5,true)',
      [id,accountId,encryptSensitivePayload({screen,code:'654321',approvalUrl:'https://www.crunchyroll.com/activate?ticket=secret'}),screen.category,screen.fingerprint]);
    return id;
  }
  function assertRejected(response) {
    assert.equal(response.code,200);
    assert.ok(response.body.rejected);
    assert.ok(response.body.messages.every(item=>!item.deviceLabel||item.deviceLabel==='Samsung Tizen TV'));
    assert.doesNotMatch(JSON.stringify(response.body.rejected), /654321|ticket=secret|approvalUrl/);
  }
  const choice={order_number:'22',device_category:'tv',device_label:'غرفة المعيشة',device_mode:'other',accepted:true};
  assert.equal((await request('select-device',choice)).body.code,'VAULT_VERIFICATION_REQUIRED');
  await pg.query("insert into audit_logs(actor_type,action,entity_type,entity_id,metadata) values('customer','crunchyroll_vault_consent','order',$1,$2)",
    [orderId,{device_binding_hash:bindingHash}]);
  await assert.rejects(pg.query("update audit_logs set metadata='{}' where action='crunchyroll_vault_consent'"),
    /immutable/);
  await assert.rejects(pg.query("delete from audit_logs where action='crunchyroll_vault_consent'"),
    /immutable/);
  await pg.query("insert into audit_logs(actor_type,action,entity_type,entity_id,metadata) values('system','other_event','order',$1,'{}')",[orderId]);
  await pg.query("update audit_logs set metadata='{\"ok\":true}' where action='other_event'");
  assert.equal((await request('start-reauth',{accepted:true,device_mode:'other'})).body.code,'SEAT_SELECTION_REQUIRED');
  assert.equal((await request('start-reauth',{accepted:true,device_mode:'trusted'})).code,400);
  assert.equal((await request('select-device',{...choice,accepted:false})).code,400);
  const embedded=await request('select-device',choice,{...headers,'user-agent':'WhatsApp/2.24 (iPhone) AppleWebKit'});
  assert.equal(embedded.code,403);
  assert.equal(embedded.body.code,'IN_APP_BROWSER');
  assert.equal((await pg.query('select crunchyroll_approval_count from orders where id=$1',[orderId])).rows[0].crunchyroll_approval_count,0);
  const untrusted=await request('select-device',{...choice,device_mode:'current'}, {...headers,
    'x-device-bind-anchor':'untrusted-browser',cookie:bindingCookieName(orderId)+'=untrusted-browser'});
  assert.equal(untrusted.code,403,JSON.stringify(untrusted.body));
  const selected=await request('select-device',{...choice,device_mode:'current'}, {...headers,'user-agent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0'});
  assert.equal(selected.code,200);
  assert.equal(Date.parse(selected.body.expiresAt)-Date.parse(selected.body.consumedAt),600_000);
  assert.equal(selected.body.account_password,undefined);
  assert.equal(selected.body.account_email,undefined);
  assert.equal(selected.body.seat.category,'tv');
  assert.equal((await pg.query('select crunchyroll_device_permanently_locked,crunchyroll_locked_device_type from orders where id=$1',[orderId])).rows[0].crunchyroll_locked_device_type,'current_device');
  assert.equal((await request('select-device',choice)).body.code,'DEVICE_PERMANENTLY_LOCKED');
  assert.equal((await request('recovery-status')).body.code,'WINDOW_ACTIVE');
  await pg.query("update orders set crunchyroll_approval_consumed_at=now()-interval '11 minutes' where id=$1",[orderId]);
  assert.equal((await request('recovery-status')).body.eligible,true);
  const concurrentRecovery=await Promise.all([request('recover-approval'),request('recover-approval')]);
  assert.deepEqual(concurrentRecovery.map(item=>item.code).sort(),[200,409]);
  assert.equal(concurrentRecovery.find(item=>item.code===409).body.code,'APPROVAL_NOT_CONSUMED');
  assert.equal((await request('start-reauth',{accepted:true,device_mode:'trusted'})).code,201);

  await sendMail('Android App');
  const ignoredFirst=await request('messages');
  assert.deepEqual(ignoredFirst.body.messages,[]);
  assert.equal(ignoredFirst.body.rejected.reason,'device');
  assert.equal((await request('messages')).body.rejected.key,ignoredFirst.body.rejected.key);
  assert.doesNotMatch(JSON.stringify(ignoredFirst.body), /Android App|654321|ticket=secret|approvalUrl/);
  assert.equal((await pg.query('select count(*)::int n from customer_evidence_logs where is_violation')).rows[0].n,0);
  account.account_mode='private';

  for (const device of ['iPhone 15 Pro']) {
    await sendMail(device);
    assertRejected(await request('messages'));
  }
  const html = '<table><tr><th>Device:</th><td>Samsung Tizen TV</td></tr><tr><th>Location:</th><td>Riyadh, Saudi Arabia</td></tr></table>' +
    '<p>Verification code: 654321</p><a href="https://www.crunchyroll.com/verify?ticket=secret">Verify</a>';
  const rawMail = ['From: mail@crunchyroll.com','Subject: Verify your new login','Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64','',Buffer.from(html).toString('base64')].join('\r\n');
  const delivery = { status(code) { this.code=code; return this; }, json() { return this; } };
  await inboundEmail({method:'POST',headers:{authorization:'Bearer test-inbound'},body:{
    from:'mail@crunchyroll.com',to:account.mailbox_alias,subject:mailSubject,textBody:rawMail,messageId:'test-mail-1',
  }},delivery);
  assert.equal(delivery.code,202);
  const firstApproved = await request('messages');
  assert.equal(firstApproved.body.featured.code,'654321');
  assert.equal(firstApproved.body.featured.approvalUrl,'https://www.crunchyroll.com/verify?ticket=secret');
  const lockedAfterMail=(await pg.query('select crunchyroll_locked_screen_fingerprint,crunchyroll_locked_device_meta from orders where id=$1',[orderId])).rows[0];
  assert.equal(lockedAfterMail.crunchyroll_locked_screen_fingerprint,parse('Samsung Tizen TV').fingerprint);
  assert.equal(lockedAfterMail.crunchyroll_locked_device_meta.screen_name,'Samsung Tizen TV');
  assert.equal(lockedAfterMail.crunchyroll_locked_device_meta.location,'Riyadh, Saudi Arabia');
  assert.equal((await request('start-reauth',{accepted:true,device_mode:'other'})).body.code,'DEVICE_PERMANENTLY_LOCKED');
  assert.equal((await request('start-reauth',{accepted:true,device_mode:'trusted'})).body.code,'APPROVAL_ALREADY_CONSUMED');
  await sendMail('Samsung Tizen TV');
  await inboundEmail({method:'POST',headers:{authorization:'Bearer test-inbound'},body:{
    from:'mail@crunchyroll.com',to:account.mailbox_alias,subject:'New login',
    textBody:'Device: Samsung Tizen TV\nLocation: Riyadh, Saudi Arabia\nhttps://www.crunchyroll.com/activate?ticket=another',
    messageId:'test-mail-with-approval-link',
  }},delivery);
  assert.equal(delivery.code,202);
  const bothApprovals=await request('messages');
  assert.equal(bothApprovals.body.featured.approvalUrl,'https://www.crunchyroll.com/activate?ticket=another');
  assert.ok(bothApprovals.body.messages.length>=3);
  assert.ok(bothApprovals.body.messages.every(item=>item.approvalUrl?.startsWith('https://www.crunchyroll.com/')));
  assert.ok(bothApprovals.body.messages.some(item=>item.approvalUrl?.endsWith('ticket=another')));
  await sendMail('LG WebOS TV');
  assertRejected(await request('messages'));
  assertRejected(await request('messages'));
  const attempt=await sendMail('iPhone 15 Pro');
  const rejected=await request('messages');
  assertRejected(rejected);
  assert.equal(rejected.body.rejected.reason,'device_or_location');
  assert.ok(rejected.body.messages.every(item=>item.deviceLabel==='Samsung Tizen TV'));
  assert.equal((await request('swap-screen',{attempt_id:attempt,owner_proof:'٤٥٦٧'})).body.code,'DEVICE_PERMANENTLY_LOCKED');
  assert.equal((await pg.query('select bound_stream_device_fingerprint from orders where id=$1',[orderId])).rows[0].bound_stream_device_fingerprint,parse('Samsung Tizen TV').fingerprint);

  const { rows: evidence }=await pg.query('select event_type,is_violation from customer_evidence_logs order by id');
  assert.equal(evidence.filter(row=>row.event_type==='SEAT_DEVICE_SELECTED').length,1);
  assert.equal(evidence.filter(row=>row.event_type==='STREAM_SCREEN_BOUND').length,1);
  assert.equal(evidence.filter(row=>row.event_type==='EXACT_SCREEN_MISMATCH'&&row.is_violation).length,2);
  assert.equal(evidence.filter(row=>row.event_type==='STREAM_SCREEN_SWAPPED').length,0);
  assert.equal((await pg.query("select count(*)::int n from admin_notifications where category='security'")).rows[0].n,1);

  await pg.query("update orders set crunchyroll_approval_consumed_at=now()-interval '11 minutes' where id=$1",[orderId]);
  await pg.query("update crunchyroll_mailbox_messages set received_at=now()-interval '6 minutes' where email_account_id=$1",[accountId]);
  assert.equal((await request('recovery-status')).body.code,'RECOVERY_ALREADY_USED');
  await pg.query('update orders set crunchyroll_approval_recoveries_used=0 where id=$1',[orderId]);
  assert.equal((await request('recovery-status')).body.code,'EMAIL_RECEIVED');
  assert.equal((await request('recover-approval')).body.code,'EMAIL_RECEIVED');
  await assert.rejects(pg.query("update audit_logs set metadata='{}'::jsonb where action='crunchyroll_vault_consent'"),/immutable/);
  account.account_mode='shared';

  for (const category of ['tv','android','console']) {
    const id=randomUUID();
    await pg.query(`insert into orders(id,order_number,payment_status,status,bound_stream_device_type,bound_stream_device_fingerprint)
      values($1,$2,'paid','delivered',$3,$4)`,[id,category,category,category]);
    await pg.query('insert into account_assignments values($1,$2,null)',[id,accountId]);
  }
  await pg.query("select detect_unknown_crunchyroll_screen($1,'unknown','Unknown TV','message-id')",[accountId]);
  await pg.query("select detect_unknown_crunchyroll_screen($1,'unknown','Unknown TV','message-id')",[accountId]);
  assert.equal((await pg.query("select count(*)::int n from admin_notifications where severity='critical' and entity_type='email_account'")).rows[0].n,1);

  await pg.query("update orders set bound_stream_device_type='tv',bound_stream_device_fingerprint=$2 where id=$1",
    [orderId,parse('Samsung Tizen TV').fingerprint]);
  const seatAssignments=(await pg.query('select count(*)::int n from account_assignments where email_account_id=$1 and released_at is null',[accountId])).rows[0].n;
  const resetRequest=(requestHeaders=headers,phoneLast4='4567')=>request('tv-self-reset',{accepted:true,phoneLast4},requestHeaders);
  assert.equal((await resetRequest({...headers,'x-device-bind-anchor':'untrusted',cookie:bindingCookieName(orderId)+'=untrusted'})).code,403);
  assert.equal((await resetRequest(headers,'0000')).body.code,'PHONE_LAST4_INVALID');
  assert.equal((await pg.query('select crunchyroll_tv_reset_count from orders where id=$1',[orderId])).rows[0].crunchyroll_tv_reset_count,0);
  const resets=await Promise.all([resetRequest(),resetRequest()]);
  assert.deepEqual(resets.map(item=>item.code).sort(),[200,409]);
  const successful=resets.find(item=>item.code===200).body;
  assert.equal(successful.approvalReady,true);
  assert.equal(successful.expiresAt,undefined);
  const resetOrder=(await pg.query('select * from orders where id=$1',[orderId])).rows[0];
  assert.equal(resetOrder.crunchyroll_tv_reset_count,1);
  assert.equal(resetOrder.crunchyroll_device_permanently_locked,true);
  assert.equal(resetOrder.crunchyroll_locked_screen_fingerprint,parse('Samsung Tizen TV').fingerprint);
  assert.equal(resetOrder.crunchyroll_approval_count,0);
  assert.equal(resetOrder.crunchyroll_approval_consumed_at,null);
  assert.equal(resetOrder.bound_stream_device_fingerprint,null);
  assert.equal(resetOrder.crunchyroll_tv_reset_expected_fingerprint,parse('Samsung Tizen TV').fingerprint);
  assert.equal((await pg.query('select count(*)::int n from account_assignments where email_account_id=$1 and released_at is null',[accountId])).rows[0].n,seatAssignments);
  assert.equal((await pg.query('select count(*)::int n from service_reauth_sessions where order_id=$1 and closed_at is null',[orderId])).rows[0].n,0);
  assert.equal((await request('start-reauth',{accepted:true,device_mode:'other'})).body.code,'TV_RESET_TRUSTED_DEVICE_REQUIRED');
  const resetApproval=await request('start-reauth',{accepted:true,device_mode:'trusted'});
  assert.equal(resetApproval.code,201);
  assert.equal(Date.parse(resetApproval.body.expiresAt)-Date.parse(resetApproval.body.consumedAt),600_000);
  assert.equal((await pg.query('select count(*)::int n from service_reauth_sessions where order_id=$1 and closed_at is null',[orderId])).rows[0].n,1);
  assert.equal((await request('start-reauth',{accepted:true,device_mode:'trusted'})).body.code,'APPROVAL_ALREADY_CONSUMED');
  assert.equal((await pg.query("select count(*)::int n from audit_logs where action='tv_seat_self_reset' and entity_id=$1",[orderId])).rows[0].n,1);
  await assert.rejects(pg.query("delete from audit_logs where action='tv_seat_self_reset'"),/immutable/);
  await assert.rejects(pg.query('update orders set bound_stream_device_fingerprint=$2 where id=$1',
    [orderId,parse('LG WebOS TV').fingerprint]),/CRUNCHYROLL_DEVICE_PERMANENTLY_LOCKED/);
  await sendMail('LG WebOS TV');
  const ignoredReset=await request('messages');
  assert.deepEqual(ignoredReset.body.messages,[]);
  assert.equal(ignoredReset.body.rejected.reason,'device_or_location');
  assert.equal((await pg.query("select count(*)::int n from audit_logs where action='crunchyroll_reset_mail_rejected' and entity_id=$1",[orderId])).rows[0].n,1);
  assert.doesNotMatch(JSON.stringify(ignoredReset.body), /LG WebOS TV|654321|ticket=secret|approvalUrl/);
  assert.equal((await pg.query("select count(*)::int n from customer_evidence_logs where order_id=$1 and source_ref like 'crunchyroll-tv-reset-mail:%'",[orderId])).rows[0].n,0);
  await pg.query("update crunchyroll_mailbox_messages set received_at=now()-interval '25 minutes' where email_account_id=$1",[accountId]);
  await pg.query("update orders set crunchyroll_tv_reset_at=now()-interval '12 minutes', crunchyroll_approval_consumed_at=now()-interval '11 minutes' where id=$1",[orderId]);
  assert.deepEqual((await request('recovery-status')).body,{eligible:true,postReset:true,code:'RECOVERY_AVAILABLE'});
  const unrelated=await sendMail('LG WebOS TV');
  await pg.query("update crunchyroll_mailbox_messages set received_at=now()-interval '5 minutes' where id=$1",[unrelated]);
  assert.deepEqual((await request('recovery-status')).body,{eligible:true,postReset:true,code:'RECOVERY_AVAILABLE'});
  const noticeId=randomUUID();
  await pg.query("insert into crunchyroll_mailbox_messages(id,email_account_id,encrypted_payload,screen_category,screen_fingerprint,has_approval_action,received_at) values($1,$2,$3,'tv',$4,false,now()-interval '5 minutes')",
    [noticeId,accountId,encryptSensitivePayload({screen:parse('Samsung Tizen TV'),code:null,approvalUrl:null}),parse('Samsung Tizen TV').fingerprint]);
  assert.deepEqual((await request('recovery-status')).body,{eligible:true,postReset:true,code:'RECOVERY_AVAILABLE'});
  const recovery=await Promise.all([request('recover-approval'),request('recover-approval')]);
  assert.deepEqual(recovery.map(item=>item.code).sort(),[200,409]);
  assert.equal((await pg.query('select crunchyroll_post_reset_recovery_used from orders where id=$1',[orderId])).rows[0].crunchyroll_post_reset_recovery_used,1);
  await assert.rejects(pg.query("delete from audit_logs where action='tv_reset_zero_message_recovery'"),/immutable/);
  assert.equal((await request('start-reauth',{accepted:true,device_mode:'trusted'})).code,201);
  account.account_mode='private';
  await pg.query("update email_accounts set account_mode='private' where id=$1",[accountId]);
  await sendMail('LG WebOS TV');
  assertRejected(await request('messages'));
  assertRejected(await request('messages'));
  assert.equal((await pg.query("select count(*)::int n from customer_evidence_logs where order_id=$1 and event_type='EXACT_SCREEN_MISMATCH' and source_ref like 'crunchyroll-tv-reset-mail:%'",[orderId])).rows[0].n,1);
  await sendMail('Samsung Tizen TV','Jeddah, Saudi Arabia');
  assertRejected(await request('messages'));
  await sendMail('Samsung Tizen TV');
  assert.equal((await request('messages')).body.featured.code,'654321');
  assert.equal((await pg.query('select crunchyroll_tv_reset_expected_fingerprint from orders where id=$1',[orderId])).rows[0].crunchyroll_tv_reset_expected_fingerprint,null);
  const grant=await pg.query('select admin_grant_crunchyroll_tv_reset($1,$2) result',[orderId,'راجع الدعم خروج الشاشة نفسها']);
  assert.equal(grant.rows[0].result.code,'OK');
  assert.equal((await pg.query('select crunchyroll_tv_reset_count from orders where id=$1',[orderId])).rows[0].crunchyroll_tv_reset_count,0);
  assert.equal((await pg.query("select count(*)::int n from audit_logs where action='crunchyroll_tv_reset_granted' and entity_id=$1",[orderId])).rows[0].n,1);
  assert.equal((await resetRequest()).code,200);
  assert.equal((await pg.query('select crunchyroll_post_reset_recovery_used from orders where id=$1',[orderId])).rows[0].crunchyroll_post_reset_recovery_used,0);
  assert.equal((await resetRequest()).body.code,'TV_RESET_USED');
  assert.equal((await pg.query('select count(*)::int n from service_reauth_sessions where order_id=$1 and closed_at is null',[orderId])).rows[0].n,0);
  assert.equal((await request('start-reauth',{accepted:true,device_mode:'trusted'})).code,201);
  await pg.query("update crunchyroll_mailbox_messages set received_at=now()-interval '25 minutes' where email_account_id=$1",[accountId]);
  const matching=await sendMail('Samsung Tizen TV');
  await pg.query("update crunchyroll_mailbox_messages set received_at=now()-interval '5 minutes' where id=$1",[matching]);
  await pg.query("update orders set crunchyroll_tv_reset_at=now()-interval '12 minutes', crunchyroll_approval_consumed_at=now()-interval '11 minutes' where id=$1",[orderId]);
  assert.equal((await request('recovery-status')).body.code,'EMAIL_RECEIVED');
  assert.equal((await request('recover-approval')).body.code,'EMAIL_RECEIVED');
  assert.equal((await pg.query('select count(*)::int n from account_assignments where email_account_id=$1 and released_at is null',[accountId])).rows[0].n,seatAssignments);
  assert.equal((await pg.query('select count(*)::int n from service_reauth_sessions where order_id=$1 and closed_at is null',[orderId])).rows[0].n,1);
  assert.equal((await pg.query('select crunchyroll_locked_device_meta from orders where id=$1',[orderId])).rows[0].crunchyroll_locked_device_meta.reauth_count,1);
  const unlocked=await pg.query('select admin_unlock_crunchyroll_device($1,$2) result',[orderId,'استبدال الشاشة التالفة بعد مراجعة الدعم']);
  assert.equal(unlocked.rows[0].result.code,'OK');
  assert.equal((await pg.query('select crunchyroll_device_permanently_locked,bound_stream_device_type from orders where id=$1',[orderId])).rows[0].crunchyroll_device_permanently_locked,false);
  assert.equal((await pg.query('select count(*)::int n from account_assignments where email_account_id=$1 and released_at is null',[accountId])).rows[0].n,seatAssignments);
  assert.equal((await pg.query("select count(*)::int n from audit_logs where action='crunchyroll_device_admin_unlocked' and entity_id=$1",[orderId])).rows[0].n,1);
});
