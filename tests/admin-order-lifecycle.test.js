import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { handleAdminOrderAction } from '../lib/admin-order-actions.js';
import track from '../api/public/track.js';
import chatgpt from '../api/public/chatgpt.js';
import crunchyroll from '../api/public/crunchyroll.js';

const migrations = new URL('../supabase/migrations/', import.meta.url);
const migration = '20261203030000_admin_pgcrypto_search_path.sql';
const orderId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const secondOrder = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
const firstAccount = 'cccccccc-cccc-4ccc-accc-cccccccccccc';
const secondAccount = 'dddddddd-dddd-4ddd-addd-dddddddddddd';
const sharedAccount = 'eeeeeeee-eeee-4eee-aeee-eeeeeeeeeeee';
const token = 'tracking_token_lifecycle_123456789';

function response() {
  return {
    headers: new Map(),
    status(code) { this.statusCode = code; return this; },
    setHeader(key, value) { this.headers.set(key, value); return this; },
    json(body) { this.body = body; return this; },
  };
}

test('admin TV reset grant requires a reason and reaches the dedicated RPC', async () => {
  const request = { method:'POST',query:{ orderNumber:'90001' },
    body:{ action:'grant_tv_self_reset',orderId,reason:'خرج العميل من شاشته الموثّقة' } };
  const calls=[];
  const granted=await handleAdminOrderAction(request,response(),async (path,options)=>{
    calls.push([path,JSON.parse(options.body)]);
    return { ok:true,json:async()=>({ code:'OK' }) };
  });
  assert.equal(granted.statusCode,200);
  assert.deepEqual(calls,[['rpc/admin_grant_crunchyroll_tv_reset',
    { p_order_id:orderId,p_reason:request.body.reason }]]);
  const missing=await handleAdminOrderAction({ ...request,body:{...request.body,reason:''} },response(),async()=>{
    assert.fail('RPC must not run without an admin reason');
  });
  assert.equal(missing.statusCode,400);
});

test('permanent Crunchyroll device unlock requires an admin reason and uses the dedicated RPC', async () => {
  const request={method:'POST',query:{orderNumber:'90001'},body:{
    action:'unlock_crunchyroll_device',orderId,reason:'استبدال شاشة تالفة بعد مراجعة الدعم'}};
  const calls=[];
  const result=await handleAdminOrderAction(request,response(),async(path,options)=>{
    calls.push([path,JSON.parse(options.body)]);
    return {ok:true,json:async()=>({code:'OK'})};
  });
  assert.equal(result.statusCode,200);
  assert.deepEqual(calls,[['rpc/admin_unlock_crunchyroll_device',
    {p_order_id:orderId,p_reason:request.body.reason}]]);
  const denied=await handleAdminOrderAction({...request,body:{...request.body,reason:''}},response(),async()=>{
    assert.fail('Unlock must not run without a reason');
  });
  assert.equal(denied.statusCode,400);
});

test('activation uses the established lifecycle RPC when the new function is missing from the schema cache', async () => {
  const calls = [];
  const result = await handleAdminOrderAction({ method: 'POST', query: { orderNumber: '90001' },
    body: { action: 'activate_with_account', orderId, accountId: firstAccount } }, response(), async (path, request) => {
    calls.push([path, JSON.parse(request.body)]);
    if (path === 'rpc/admin_activate_order_with_account') return { ok: false, json: async () => ({ code: 'PGRST202' }) };
    const action = JSON.parse(request.body).p_action;
    return { ok: true, json: async () => ({ code: 'OK', status: action === 'activate' ? 'active' : 'suspended' }) };
  });
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.status, 'active');
  assert.equal(result.body.account_id, firstAccount);
  assert.deepEqual(calls.map(([path, body]) => [path, body.p_action]), [
    ['rpc/admin_activate_order_with_account', undefined],
    ['rpc/admin_order_lifecycle_action', 'reassign_account'],
    ['rpc/admin_order_lifecycle_action', 'activate'],
  ]);
});

test('schema cache fallback can activate an order already assigned to the selected account', async () => {
  const result = await handleAdminOrderAction({ method: 'POST', query: { orderNumber: '90001' },
    body: { action: 'activate_with_account', orderId, accountId: firstAccount } }, response(), async (path, request) => {
    if (path === 'rpc/admin_activate_order_with_account') return { ok: false, json: async () => ({ code: 'PGRST202' }) };
    return { ok: true, json: async () => ({ code: JSON.parse(request.body).p_action === 'reassign_account' ? 'INVALID_ACCOUNT' : 'OK', status: 'active' }) };
  });
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.status, 'active');
});

test('missing SQL dependency falls back and reports the actual failing function if both paths fail', async () => {
  const request = { method: 'POST', query: { orderNumber: '90001' },
    body: { action: 'activate_with_account', orderId, accountId: firstAccount } };
  const succeeded = await handleAdminOrderAction(request, response(), async (path, options) =>
    path === 'rpc/admin_activate_order_with_account'
      ? { ok: false, json: async () => ({ code: '42883', message: 'function public.claim_order_inventory_seat(orders, uuid) does not exist' }) }
      : { ok: true, json: async () => ({ code: 'OK', status: JSON.parse(options.body).p_action === 'activate' ? 'active' : 'suspended' }) });
  assert.equal(succeeded.statusCode, 200);
  const failed = await handleAdminOrderAction(request, response(), async path =>
    path === 'rpc/admin_activate_order_with_account'
      ? { ok: false, json: async () => ({ code: '42883' }) }
      : { ok: false, json: async () => ({ code: '42883', message: 'function public.claim_order_inventory_seat(orders, uuid) does not exist' }) });
  assert.equal(failed.statusCode, 503);
  assert.equal(failed.body.code, '42883');
  assert.match(failed.body.message, /claim_order_inventory_seat/);
});

test('administrative lifecycle releases inventory, masks portals and records actions', async context => {
  const pg = new PGlite({ extensions: { pgcrypto } });
  context.after(() => pg.close());
  await pg.exec('create role anon; create role authenticated; create role service_role; create schema auth; create table auth.users(id uuid primary key);');
  for (const name of (await readdir(migrations)).filter(name => name <= migration && name.endsWith('.sql')).sort()) {
    if (name === migration) await pg.exec('create schema extensions; alter extension pgcrypto set schema extensions;');
    try { await pg.exec(await readFile(new URL(name, migrations), 'utf8')); }
    catch (error) { throw new Error(name + ': ' + error.message, { cause: error }); }
  }

  await pg.query(`insert into stores (salla_merchant_id, name) values ('fixture', 'Fixture')`);
  await pg.query(`insert into orders (id, store_id, salla_order_id, order_number, service_type, payment_status, status,
    access_token_hash, access_token_expires_at, expires_at, tracking_token, requested_account_mode)
    select $1, id, 'salla1', '12345', 'crunchyroll', 'paid', 'active', 'hash', now()+interval '1 day',
      now()+interval '30 days', $2, 'private' from stores`, [orderId, token]);
  await pg.query(`insert into orders (id, store_id, salla_order_id, order_number, service_type, payment_status, status,
    access_token_hash, access_token_expires_at, expires_at, requested_account_mode)
    select $1, id, 'salla2', '54321', 'crunchyroll', 'paid', 'active', 'hash', now()+interval '1 day',
      now()+interval '30 days', 'private' from stores`, [secondOrder]);
  await pg.query(`insert into email_accounts (id, store_id, mailbox_alias, service_type, encrypted_connection, account_mode)
    select candidate.id, s.id, candidate.alias, 'crunchyroll', '{}', 'private'
    from stores s cross join (values ($1::uuid,'a@example.com'),($2::uuid,'b@example.com')) candidate(id,alias)`,
  [firstAccount, secondAccount]);
  await pg.query('insert into account_assignments (order_id,email_account_id) values ($1,$2),($3,$4)',
    [orderId, firstAccount, secondOrder, secondAccount]);

  const action = async (name, options = {}) => {
    const result = await handleAdminOrderAction({
      method: 'POST', query: { orderNumber: options.orderNumber || '12345' },
      body: { action: name, ...options },
    }, response(), async (path, request) => {
      const params = JSON.parse(request.body);
      const activating = name === 'activate_with_account';
      assert.equal(path, activating ? 'rpc/admin_activate_order_with_account' : 'rpc/admin_order_lifecycle_action');
      const { rows } = activating
        ? await pg.query('select public.admin_activate_order_with_account($1,$2,$3,$4) as result', [
          params.p_order_number, params.p_order_id, params.p_account_id, params.p_reason,
        ])
        : await pg.query('select public.admin_order_lifecycle_action($1,$2,$3,$4,$5,$6,$7) as result', [
          params.p_order_number, params.p_action, params.p_order_id, params.p_reason, params.p_days, params.p_expires_at, params.p_account_id,
        ]);
      return { ok: true, json: async () => rows[0].result };
    });
    assert.notEqual(result.statusCode, 502);
    return result;
  };

  const { rows: [manual] } = await pg.query(`select admin_create_manual_order(jsonb_build_object(
    'store_id',(select id from stores),'salla_order_id','manual:90001','order_number','90001','service_type','crunchyroll',
    'status','suspended','requested_account_mode','shared','access_token_hash','fixture-hash',
    'access_token_expires_at',now()+interval '1 day','starts_at',now(),'expires_at',now()+interval '90 days',
    'duration_days',90,'has_warranty',false,'warranty_days',0), false, 'ملاحظة إدارية') as result`);
  assert.equal(manual.result.code, 'OK');
  assert.equal(manual.result.assigned, false);
  const { rows: [manualOrder] } = await pg.query(`select o.status, o.duration_days, e.event_details_ar
    from orders o join customer_evidence_logs e on e.order_id=o.id where o.id=$1 and e.event_type='ADMIN_ACTION'`, [manual.result.id]);
  assert.equal(manualOrder.status, 'suspended');
  assert.equal(manualOrder.duration_days, 90);
  assert.match(manualOrder.event_details_ar, /ملاحظة إدارية/);

  await pg.query(`insert into email_accounts (id, store_id, mailbox_alias, service_type, encrypted_connection, account_mode, max_slots)
    select $1, id, 'profiles@example.com', 'crunchyroll', '{}', 'shared', 4 from stores`, [sharedAccount]);
  assert.equal((await action('activate_with_account', { orderNumber: '90001' })).statusCode, 400);
  assert.equal((await action('activate_with_account', { orderNumber: '90001', accountId: firstAccount })).body.code, 'ACCOUNT_UNAVAILABLE');
  const activated = await action('activate_with_account', { orderNumber: '90001', accountId: sharedAccount, reason: 'تأكيد الدفع' });
  assert.equal(activated.body.status, 'active');
  assert.equal(activated.body.profile_number, 1);
  const { rows: [assignedManual] } = await pg.query(`select o.status, o.requested_account_mode, aa.email_account_id, aa.profile_number
    from orders o join account_assignments aa on aa.order_id=o.id where o.id=$1`, [manual.result.id]);
  assert.deepEqual(assignedManual, { status: 'active', requested_account_mode: 'shared', email_account_id: sharedAccount, profile_number: 1 });

  assert.equal((await action('reassign_account', { accountId: secondAccount })).body.code, 'ACCOUNT_UNAVAILABLE');
  assert.equal((await action('suspend')).body.status, 'suspended');
  assert.equal((await pg.query('select released_at from account_assignments where order_id=$1', [orderId])).rows[0].released_at, null);
  assert.equal((await action('activate')).body.status, 'active');

  await pg.query(`update orders set status='suspended_security', locked_device_name='fixture', device_bind_token_hash='bound',
    locked_browser_fingerprint_hash='browser', customer_device_resets_used=1, free_resets_remaining=0, security_strikes=2,
    cooldown_until=now()+interval '12 hours' where id=$1`, [orderId]);
  await pg.query(`insert into order_verification_bursts (order_id,cooldown_until) values ($1,now()+interval '30 minutes')`, [orderId]);
  assert.equal((await action('reset_device_lock')).statusCode, 200);
  assert.equal((await action('clear_strikes')).body.status, 'active');
  const { rows: [reset] } = await pg.query(`select locked_device_name, device_bind_token_hash, locked_browser_fingerprint_hash,
    customer_device_resets_used, free_resets_remaining, security_strikes, cooldown_until from orders where id=$1`, [orderId]);
  assert.deepEqual(reset, { locked_device_name: null, device_bind_token_hash: null, locked_browser_fingerprint_hash: null,
    customer_device_resets_used: 0, free_resets_remaining: 1, security_strikes: 0, cooldown_until: null });
  assert.equal((await pg.query('select 1 from order_verification_bursts where order_id=$1', [orderId])).rows.length, 0);

  await pg.query(`update orders set bound_stream_device_type='tv', bound_stream_device_fingerprint='screen',
    customer_screen_swaps_used=1 where id=$1`, [orderId]);
  assert.equal((await action('reset_stream_screen')).statusCode, 409);
  assert.deepEqual((await pg.query('select bound_stream_device_type, bound_stream_device_fingerprint, customer_screen_swaps_used from orders where id=$1', [orderId])).rows[0],
    { bound_stream_device_type: 'tv', bound_stream_device_fingerprint: 'screen', customer_screen_swaps_used: 1 });

  assert.equal((await action('expire')).body.released, true);
  assert.equal((await action('extend_days', { days: 7 })).body.status, 'active');
  assert.equal((await pg.query('select released_at from account_assignments where order_id=$1', [orderId])).rows[0].released_at, null);
  assert.equal((await action('cancel', { orderNumber: '54321' })).body.released, true);
  assert.equal((await action('reassign_account', { accountId: secondAccount })).body.account_id, secondAccount);
  assert.equal((await action('cancel', { reason: 'طلب العميل' })).body.released, true);
  assert.equal((await action('cancel')).body.released, false);
  assert.equal((await action('activate')).body.code, 'ORDER_CANCELLED');
  assert.equal((await pg.query('select assigned from assign_order_to_available_account($1)', [orderId])).rows[0].assigned, false);
  assert.equal((await pg.query('select * from account_assignments where released_at is null')).rows.length, 1);
  await pg.query('update orders set expires_at=now()-interval \'1 day\' where id=$1', [orderId]);
  await pg.query('select * from reconcile_account_assignments()');
  await pg.query("select * from revoke_salla_order('salla1','refunded')");

  const { rows: events } = await pg.query(`select event_type,event_title_ar,event_details_ar,created_at from customer_evidence_logs
    where order_id=$1 and event_type='ADMIN_ACTION' order by id`, [orderId]);
  assert.equal(events.length, 9);
  assert.match(events[2].event_title_ar, /فك قفل المتصفح/);
  assert.match(events[3].event_title_ar, /تصفير المخالفات/);
  assert.match(events[7].event_details_ar, /طلب العميل/);
  assert.ok(events.every(event => event.created_at instanceof Date));

  for (const [key, value] of Object.entries({ SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_ROLE_KEY: 'fixture', CREDENTIALS_ENCRYPTION_KEY: 'fixture', DEVICE_BINDING_SECRET: 'fixture-device-binding' })) {
    const previous = process.env[key];
    process.env[key] = value;
    context.after(() => previous === undefined ? delete process.env[key] : (process.env[key] = previous));
  }
  context.mock.method(globalThis, 'fetch', async url => {
    const path = new URL(url).pathname;
    if (path === '/rest/v1/system_settings') return Response.json([]);
    if (path === '/rest/v1/rpc/take_public_rate_limit') return Response.json(true);
    assert.equal(path, '/rest/v1/orders');
    const { rows: [row] } = await pg.query('select id,status,service_type,expires_at from orders where id=$1', [orderId]);
    return Response.json([{ ...row, account_assignments: [{ email_accounts: { totp_secret: 'secret', encrypted_connection: 'secret' } }] }]);
  });
  for (const [handler, method, route] of [[track, 'GET', 'credentials'], [chatgpt, 'POST', 'totp'], [crunchyroll, 'POST', 'reset-screen']]) {
    const res = response();
    await handler({ method, query: { token, _route: route, view: route === 'credentials' ? route : undefined }, body: {}, headers: {} }, res);
    assert.equal(res.statusCode, 410);
    assert.equal(res.body.code, 'ORDER_CANCELLED');
    assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
    assert.doesNotMatch(JSON.stringify(res.body), /secret|password|account_assignments/);
  }
});
