import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { detectedPortalType, portalLink, portalRoute, productPortal } from '../lib/portal-routing.js';
import { handler as webhook } from '../api/webhooks/salla.js';
import lookup from '../api/public/lookup.js';
import track from '../api/public/track.js';
import { syncLateSallaOrders } from '../lib/salla-late-orders.js';
import { preauthCookie } from './helpers/preauth-cookie.js';

const reply = () => ({ statusCode: 200, status(code) { this.statusCode = code; return this; }, setHeader() { return this; }, json(body) { this.body = body; return this; } });

test('every product has a portal decision, with safe defaults and SKU detection', () => {
  const gemini = {name:'اشتراك جيمني برو شهر | على ايميلك | Gemini Pro (عرض لفترة محدودة)'};
  assert.deepEqual(productPortal(gemini,null),{portal_type:'main',portal_url:'https://advpro.app'});
  assert.equal(productPortal(gemini,{portal_type:'none'}).portal_type,'none');
  assert.equal(productPortal({name:'اشتراك كرانشي شهر'},{service_type:'crunchyroll',portal_type:'none'}).portal_type,'crunchyroll');
  assert.equal(detectedPortalType({name:'Google Gemini – رابط تفعيل عرض 18 شهرًا'}),'none');
  assert.equal(detectedPortalType({ name: 'اشتراك عام' }), 'none');
  assert.equal(detectedPortalType({ sku: 'CRUNCHYROLL-30' }), 'crunchyroll');
  assert.equal(detectedPortalType({ name: 'كرانشي رول' }), 'crunchyroll');
  assert.equal(detectedPortalType({ name: 'Crunchy Roll 30 days' }), 'crunchyroll');
  assert.deepEqual(productPortal({ name: 'منتج مباشر' }, null), { portal_type: 'none', portal_url: null });
  assert.deepEqual(productPortal({ name: 'كرانشي' }, { portal_type: 'main' }), { portal_type: 'main', portal_url: 'https://advpro.app' });
  assert.equal(portalLink('crunchyroll', '123'), 'https://anime.advpro.app?order=123');
  assert.equal(portalLink('none', '123'), null);
});

test('a confirmed Crunchyroll order with an old no-portal flag reaches its secure portal', () => {
  const crunchy = { order_number:'000', service_type:'crunchyroll', product_name:'كرانشي رول', portal_type:'none' };
  assert.equal(portalRoute(crunchy, 'crunchyroll'), null);
  assert.equal(portalRoute(crunchy, 'main')?.targetPortalUrl, 'https://anime.advpro.app');
  assert.equal(portalRoute({ ...crunchy, product_name:'تسليم مباشر' }, 'crunchyroll')?.code, 'no_portal_product');
  assert.equal(portalRoute({ ...crunchy, service_type:'general_subscription' }, 'crunchyroll')?.code, 'no_portal_product');
});

test('manual Salla links preserve paid provisioning, mixed routing and duplicate handling without order writes', async context => {
  const env = { SUPABASE_URL: 'https://database.test', SUPABASE_SERVICE_ROLE_KEY: 'test-service-key', SALLA_WEBHOOK_SECRET: 'test-webhook-secret', SALLA_ACCESS_TOKEN: 'test-access-token' };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key]; process.env[key] = value;
    context.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const itemRows = new Map(), orderPatches = [], deliveries = [], snapshots = [];
  let duplicate = false, allocations = 0, paused = false;
  context.mock.method(globalThis, 'fetch', async (input, options = {}) => {
    const url = new URL(input);
    if (url.hostname === 'api.salla.dev') {
      deliveries.push({ url: url.pathname, body: JSON.parse(options.body) });
      return Response.json({success:false},{status:401});
    }
    const path = url.pathname;
    if (path.endsWith('/processed_webhook_events')) return Response.json([]);
    if (path.endsWith('/salla_product_mappings')) return Response.json([]);
    if (path.endsWith('/loyalty_ingest_salla_order')) {
      const {p_order_id,p_items} = JSON.parse(options.body);
      assert.equal(p_items[0].payment_confirmed,true);
      if(p_order_id==='salla-renew'){
        assert.equal(p_items[0].portal_product_id,'301947820');
        assert.equal(p_items[0].requested_account_mode,'shared');
      }
      assert.equal(p_items[0].ordered_at, '2026-12-19T13:51:03.000Z');
      assert.ok(snapshots.some(snapshot => snapshot.p_order_id === p_order_id), 'save the order before paid processing');
      return Response.json(duplicate ? null : 'stored-order-id');
    }
    if (path.endsWith('/record_salla_order_snapshot')) {
      snapshots.push(JSON.parse(options.body));
      return Response.json('stored-order-id');
    }
    if (path.endsWith('/orders')) {
      if (options.method === 'PATCH') { orderPatches.push(JSON.parse(options.body)); return Response.json([]); }
      return Response.json([{ id: 'stored-order-id' }]);
    }
    if (path.endsWith('/salla_order_portal_items')) {
      if (options.method === 'POST') {
        const item = JSON.parse(options.body);
        if (!itemRows.has(item.item_key)) itemRows.set(item.item_key, { ...item, portal_link_dispatched: false });
        return Response.json([]);
      }
      if (options.method === 'PATCH') {
        const key = url.searchParams.get('item_key').slice(3);
        Object.assign(itemRows.get(key), JSON.parse(options.body));
        return Response.json([]);
      }
      return Response.json([...itemRows.values()]);
    }
    if (path.endsWith('/allocate_best_slot')) {allocations++;return Response.json({assigned:true});}
    if (path.endsWith('/admin_capacity_radar')) return Response.json([]);
    if (path.endsWith('/system_settings')) return Response.json([{ auto_assignment_paused: paused }]);
    assert.fail(`Unexpected request: ${url}`);
  });
  const pending = JSON.stringify({event:'order.created',merchant:123,data:{
    id:4321,reference_id:1234,payment_status:'pending',status:{slug:'under_review'},
    customer:{name:'Test Customer',email:'test@example.com'},
    shipping:{address:{street:'Example Street',city:'Riyadh'}},
  }});
  const pendingReply = {status(code){this.code=code;return this;},json(body){this.body=body;return this;}};
  await webhook({method:'POST',headers:{
    'x-salla-signature':createHmac('sha256',env.SALLA_WEBHOOK_SECRET).update(pending).digest('hex'),
  },body:pending},pendingReply);
  assert.equal(pendingReply.code,200);
  assert.equal(pendingReply.body.paymentPending,true);
  assert.equal(snapshots[0].p_customer.street,'Example Street');
  assert.equal(snapshots[0].p_merchant_id,'123');
  assert.equal(deliveries.length,0);
  const recovered = await syncLateSallaOrders({
    accessToken:'test-token', merchantId:123, orderId:'4322',
    fetcher:async () => Response.json({data:{id:4322,reference_id:1235,payment_status:'pending'}}),
  });
  assert.equal(recovered.results[0].status,'pending_payment');
  assert.equal(snapshots[1].p_order_id,'4322');
  const send = async (orderId, orderNumber, items) => {
    const raw = JSON.stringify({ event: 'order.payment.updated', merchant: { id: 'merchant' }, data: {
      id: orderId, reference_id: orderNumber, date:{date:'2026-12-19 16:51:03',timezone:'Asia/Riyadh'}, payment_status: 'paid', customer: { id: 'customer' }, items,
    } });
    const signature = createHmac('sha256', env.SALLA_WEBHOOK_SECRET).update(raw).digest('hex');
    const response = reply();
    await webhook({ method: 'POST', headers: { 'x-salla-signature': signature }, body: Buffer.from(raw) }, response);
    return response;
  };
  const none = await send('salla-none', '101', [{ id: 'item-none', product: { id: 'p-none', name: 'تسليم مباشر' } }]);
  assert.equal(none.statusCode, 200);
  assert.equal(none.body.noPortalProduct, true);
  assert.equal(orderPatches[0].portal_type, 'none');
  assert.equal(orderPatches[0].portal_url, null);
  assert.equal(deliveries.length, 0);
  itemRows.clear();
  const mixedItems = [
    { id: 'item-cr', product: { id: 'p-cr', name: 'كرانشي رول شهر' } },
    { id: 'item-direct', product: { id: 'p-direct', name: 'تسليم مباشر' } },
  ];
  const mixed = await send('salla-mixed', '202', mixedItems);
  assert.equal(mixed.statusCode, 200);
  assert.equal(mixed.body.assigned,true);
  assert.equal(allocations,1);
  assert.ok(orderPatches.some(p=>p.portal_type==='crunchyroll'));
  assert.ok(orderPatches.every(p=>!Object.hasOwn(p,'portal_link_dispatched')));
  assert.equal(itemRows.get('item-direct').portal_type, 'none');
  assert.equal(itemRows.get('item-cr').portal_type, 'crunchyroll');
  assert.equal(itemRows.get('item-cr').portal_url,'https://anime.advpro.app');
  assert.equal(itemRows.get('item-cr').portal_link_dispatched,false);
  assert.deepEqual(deliveries,[]);
  duplicate = true;
  assert.equal((await send('salla-mixed', '202', mixedItems)).statusCode, 200);
  assert.equal(deliveries.length,0);
  assert.equal(allocations,1);
  duplicate=false;
  const renewed=await send('salla-renew','204',[{id:'renewal',product:{id:301947820,name:'رابط دفع كرانشي'}}]);
  assert.equal(renewed.statusCode,200);
  assert.equal(allocations,2);
  paused=true;
  const main=await send('salla-main','205',[{id:'item-main',product:{id:'p-main',name:'اشتراك جيمني برو شهر | على ايميلك | Gemini Pro'}}]);
  assert.equal(main.statusCode,200);
  assert.equal(main.body.pendingAssignment,true);
  assert.equal(itemRows.get('item-main').portal_url,'https://advpro.app');
  assert.equal(deliveries.length,0);
});

test('cross-portal recognition exposes only routing data, never customer or vault fields', async context => {
  const env = { SUPABASE_URL: 'https://database.test', SUPABASE_SERVICE_ROLE_KEY: 'test-service-key', DEVICE_BINDING_SECRET: 'test-binding-secret' };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key]; process.env[key] = value;
    context.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  let portalType = 'crunchyroll';
  let savedOrderNumber = '303', referenceNumber = null;
  context.mock.method(globalThis, 'fetch', async input => {
    const path = new URL(input).pathname;
    if (path.endsWith('/take_public_rate_limit')) return Response.json(true);
    if (path.endsWith('/system_settings')) return Response.json([]);
    if (path.endsWith('/public_lookup_limits')) return Response.json([{ failed_attempts: 0, blocked_until: null }]);
    if (path.endsWith('/check_order_enumeration_limit')) return Response.json([{ allowed: true }]);
    if (path.endsWith('/check_lookup_failure_guard')) return Response.json({blocked:false});
    if (path.endsWith('/orders')) return Response.json([{ id: 'id-private',tracking_token:'saved-private-tracking-token', portal_type: portalType, service_type: 'crunchyroll',
      order_number: savedOrderNumber, reference_id:referenceNumber, product_name:'Direct', salla_status:'completed', customer_email: 'private@example.com', account_password: 'vault-secret', payment_status: 'paid', status: 'active' }]);
    assert.fail(`Unexpected lookup request: ${path}`);
  });
  const search = async () => {
    const response = reply();
    await lookup({ method: 'POST', headers: { host: 'advpro.app', cookie: preauthCookie() },
      socket: { remoteAddress: '192.0.2.10' }, body: { orderNumber: '303' } }, response);
    return response;
  };
  const wrong = await search();
  assert.equal(wrong.statusCode, 200);
  assert.equal(wrong.body.generalDetails,true);
  assert.match(wrong.body.redirectTo,/^\/lt_/);
  assert.equal(wrong.body.targetPortalUrl,undefined);
  assert.doesNotMatch(JSON.stringify(wrong.body),/saved-private-tracking-token/);
  assert.doesNotMatch(JSON.stringify(wrong.body), /private@example.com|vault-secret|id-private/);
  portalType = 'none';
  const direct = await search();
  assert.equal(direct.statusCode, 200);
  assert.equal(direct.body.order.salla_status, 'completed');
  assert.equal(direct.body.order.product_name, 'Direct');
  assert.doesNotMatch(JSON.stringify(direct.body), /private@example.com|vault-secret|id-private/);
  assert.equal(direct.body.generalDetails,true);
  assert.match(direct.body.redirectTo,/^\/lt_/);
  assert.equal(direct.body.targetPortalUrl, undefined);
  assert.equal(direct.body.order.portal_url,null);
  const expired = reply();
  await track({method:'GET',headers:{host:'advpro.app'},query:{view:'summary',token:'lt_'+'a'.repeat(90)}},expired);
  assert.equal(expired.statusCode,403);
  assert.equal(expired.body.code,'LOOKUP_TICKET_EXPIRED');
  for (const type of ['none','main','crunchyroll']) {
    portalType = type;
    const result = await search();
    const summary = reply();
    await track({method:'GET', headers:{host:'advpro.app'}, socket:{remoteAddress:'192.0.2.10'},
      query:{view:'summary', token:result.body.trackingToken}},summary);
    assert.equal(summary.statusCode,200);
    assert.equal(summary.body.generalDetails,true);
    assert.equal(summary.body.order.portal_type,type);
    assert.equal(summary.body.order.order_number,'303');
    assert.doesNotMatch(JSON.stringify(summary.body),/private@example.com|vault-secret|id-private|tracking_token|payment_status/);
  }
  savedOrderNumber = 'manual:000'; referenceNumber = '937735309';
  const fallbackLookup = await search(), fallbackSummary = reply();
  assert.equal(fallbackLookup.body.order.order_number,'937735309');
  await track({method:'GET',headers:{host:'advpro.app'},query:{view:'summary',token:fallbackLookup.body.trackingToken}},fallbackSummary);
  assert.equal(fallbackSummary.body.order.order_number,'937735309');
});

test('portal route ignores private order fields', () => {
  const order = { portal_type: 'crunchyroll', customer_email: 'hidden@example.com', password: 'secret' };
  assert.deepEqual(portalRoute(order, 'main'), {
    code: 'wrong_portal', targetPortalUrl: 'https://anime.advpro.app', portalName: 'بوابة كرانشي رول',
    message: 'رقم طلبك مسجّل في بوابة أخرى. افتح البوابة المناسبة لمتابعة طلبك.',
  });
});
