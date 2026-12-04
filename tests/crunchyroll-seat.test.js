import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import crunchyroll from '../api/public/crunchyroll.js';
import inboundEmail from '../api/webhooks/email.js';
import { encryptPassword, encryptSensitivePayload } from '../lib/account-credentials.js';
import { bindingCookieName } from '../lib/device-binding.js';
import { setGeoTicket } from '../lib/geo-gate.js';
import { parseCrunchyrollScreen } from '../lib/crunchyroll-seat.js';

const mailSubject = 'Verify your new login';
const parse = (device, location = 'Riyadh, Saudi Arabia') =>
  parseCrunchyrollScreen(mailSubject, 'Device: ' + device + '\nLocation: ' + location);

test('uses labeled device and location fields, normalizes them and rejects incomplete identity', () => {
  const samsung = parse('Samsung Tizen TV');
  assert.equal(samsung.category, 'tv');
  assert.equal(samsung.fingerprint, parse('SAMSUNG TIZEN TV', 'Riyadh Saudi Arabia').fingerprint);
  assert.notEqual(samsung.fingerprint, parse('LG WebOS TV').fingerprint);
  assert.equal(samsung.fingerprint, parse('Samsung Tizen TV', 'Dubai, United Arab Emirates').fingerprint);
  assert.equal(samsung.country, 'SA');
  assert.equal(parse('Samsung Tizen TV', 'Dubai, United Arab Emirates').country, 'AE');
  assert.equal(parse('Apple TV').category, 'apple');
  assert.equal(parse('Android TV').category, 'tv');
  assert.equal(parse('PlayStation 5').category, 'console');
  assert.equal(parse('Windows Chrome').browserBlocked, true);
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
  `);
  const migrations = new URL('../supabase/migrations/', import.meta.url);
  const evidenceMigration = await readFile(new URL('037_customer_evidence_and_deep_hardening.sql', migrations), 'utf8');
  await pg.exec(evidenceMigration.slice(0, evidenceMigration.indexOf('create or replace function public.capture_device_evidence')));
  await pg.exec(await readFile(new URL('20261129000300_crunchyroll_seat_lock.sql', migrations), 'utf8'));
  await pg.exec(await readFile(new URL('20261202020000_crunchyroll_approval_once.sql', migrations), 'utf8'));
  await pg.exec(await readFile(new URL('20261203010000_crunchyroll_approval_ten_minutes.sql', migrations), 'utf8'));
  await pg.exec(await readFile(new URL('20261203041000_crunchyroll_approval_resume.sql', migrations), 'utf8'));
  await pg.exec(await readFile(new URL('20261204000000_permanent_stream_device.sql', migrations), 'utf8'));
  await pg.exec(await readFile(new URL('20261204020000_order_geo_countries.sql', migrations), 'utf8'));
  const previousEnv = {};
  for (const [key,value] of Object.entries({ SUPABASE_URL:'https://seat-test.invalid', SUPABASE_SERVICE_ROLE_KEY:'test-key',
    CREDENTIALS_ENCRYPTION_KEY:'test-credentials', DEVICE_BINDING_SECRET:'test-device-secret', INBOUND_EMAIL_SECRET:'test-inbound' })) {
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
  const headers = { host:'anime.advpro.app', 'x-vercel-ip-country':'SA', 'x-device-bind-anchor':portalToken,
    cookie:bindingCookieName(orderId)+'='+portalToken };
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
    if (table === 'take_public_rate_limit') return Response.json(true);
    if (table === 'inbound_verification_messages') return Response.json(options.method==='POST'?[{}]:[]);
    if (table === 'email_accounts') return Response.json([{id:accountId,mailbox_alias:account.mailbox_alias}]);
    if (['mail_delivery_logs','detect_unknown_crunchyroll_screen','record_mail_security_event'].includes(table)) return Response.json([]);
    if (table === 'orders') {
      if(options.method==='PATCH'){
        const updates=JSON.parse(options.body);
        if(updates.locked_device_meta)await pg.query('update orders set locked_device_meta=$1 where id=$2',[updates.locked_device_meta,orderId]);
        return Response.json([]);
      }
      const { rows } = await pg.query('select * from orders where id=$1',[orderId]);
      return Response.json([{...rows[0], account_assignments:[{email_account_id:accountId,email_accounts:account}]}]);
    }
    if (table === 'account_assignments') return Response.json([{email_accounts:account}]);
    if (table === 'audit_logs') {
      if(options.method==='POST'){
        const event=JSON.parse(options.body);
        await pg.query('insert into audit_logs(actor_type,action,entity_type,entity_id,metadata) values($1,$2,$3,$4,$5)',
          [event.actor_type,event.action,event.entity_type,event.entity_id,event.metadata]);
        return Response.json({});
      }
      const action=url.searchParams.get('action')?.slice(3)||'crunchyroll_vault_consent';
      const { rows } = await pg.query('select metadata from audit_logs where entity_id=$1 and action=$2 order by created_at desc limit 3',
        [orderId,action]);
      return Response.json(rows);
    }
    if(table==='admin_notifications')return Response.json({});
    if (table === 'service_reauth_sessions') {
      return Response.json((await pg.query('select * from service_reauth_sessions where order_id=$1 and closed_at is null order by started_at desc limit 1',[orderId])).rows);
    }
    if (table === 'crunchyroll_mailbox_messages') {
      if (options.method === 'POST') {
        const { email_account_id, encrypted_payload } = JSON.parse(options.body);
        await pg.query('insert into crunchyroll_mailbox_messages(id,email_account_id,encrypted_payload) values($1,$2,$3)',
          [randomUUID(),email_account_id,encrypted_payload]);
        return new Response(null,{status:201});
      }
      return Response.json((await pg.query('select * from crunchyroll_mailbox_messages where received_at >= $1 order by received_at desc,id desc limit 1',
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
    if (table === 'check_order_verification_burst') return Response.json(0);
    assert.fail('Unexpected REST call: ' + url.pathname);
  });
  async function request(route, body = {}, requestHeaders = headers) {
    const response = {
      setHeader() { return this; },
      status(code) { this.code=code; return this; },
      json(value) { this.body=value; return this; },
    };
    await crunchyroll({ method:route==='messages'?'GET':'POST', headers:{ ...requestHeaders, 'x-real-ip':'192.0.2.' + (++requestNumber) },
      query:{_route:route,token}, body:{token,...body} },response);
    return response;
  }
  async function sendMail(device, location) {
    const id=randomUUID(), screen=parse(device, location);
    await pg.query('insert into crunchyroll_mailbox_messages(id,email_account_id,encrypted_payload) values($1,$2,$3)',
      [id,accountId,encryptSensitivePayload({screen,code:'654321',approvalUrl:'https://www.crunchyroll.com/activate?ticket=secret'})]);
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

  for (const device of ['Android App','iPhone 15 Pro']) {
    await sendMail(device);
    assertBlocked(await request('messages'),'STREAM_DEVICE_CATEGORY_MISMATCH');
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
  await sendMail('Samsung Tizen TV','Berlin, Germany');
  const held=await request('messages');
  assert.equal(held.code,409);assert.equal(held.body.code,'APPROVAL_COUNTRY_MISMATCH');
  assert.doesNotMatch(JSON.stringify(held.body),/654321|ticket=secret/);
  const foreignRequest={headers:{...headers,'x-vercel-ip-country':'DE','user-agent':'Safari test'}};
  const cookieResponse={headers:{},getHeader(name){return this.headers[name]},setHeader(name,value){this.headers[name]=value}};
  setGeoTicket(cookieResponse,foreignRequest,{id:orderId,device_bind_token_hash:bindingHash},'verified','DE');
  const foreignHeaders={...foreignRequest.headers,cookie:headers.cookie+'; '+cookieResponse.headers['Set-Cookie'].split(';')[0]};
  const requiresDeclaration=await request('messages',{},foreignHeaders);
  assert.equal(requiresDeclaration.code,409);assert.equal(requiresDeclaration.body.code,'APPROVAL_COUNTRY_DECLARATION_REQUIRED');
  await pg.query("insert into audit_logs(actor_type,action,entity_type,entity_id,metadata) values('customer','crunchyroll_geo_declaration','order',$1,$2)",
    [orderId,{device_binding_hash:bindingHash,detected_country:'DE',personal_device_confirmed:true}]);
  const foreignApproved=await request('messages',{},foreignHeaders);
  assert.equal(foreignApproved.code,200);assert.equal(foreignApproved.body.featured.code,'654321');
  assert.equal((await pg.query('select locked_device_meta from orders where id=$1',[orderId])).rows[0].locked_device_meta.message_country,'DE');
  assert.equal((await request('start-reauth',{accepted:true,device_mode:'other'})).body.resumed,true);
  assert.equal((await request('start-reauth',{accepted:true,device_mode:'trusted'})).body.resumed,true);
  await sendMail('Samsung Tizen TV');
  assert.equal((await request('messages')).body.featured.code,'654321');
  await sendMail('LG WebOS TV');
  assertBlocked(await request('messages'),'EXACT_SCREEN_MISMATCH');
  assertBlocked(await request('messages'),'EXACT_SCREEN_MISMATCH');
  const attempt=await sendMail('iPhone 15 Pro');
  const rejected=await request('messages');
  assertBlocked(rejected,'EXACT_SCREEN_MISMATCH');
  assert.equal(rejected.body.approved_screen,'Samsung Tizen TV');
  assert.equal(rejected.body.can_swap_screen,false);
  assert.equal((await request('swap-screen',{attempt_id:attempt,owner_proof:'4567'})).body.code,'STREAM_DEVICE_PERMANENTLY_LOCKED');
  await sendMail('LG WebOS TV');
  assert.equal((await request('messages')).body.can_swap_screen,false);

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
});
