import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { normalizeOrderNumber } from '../lib/order-number.js';
import { bindingError } from '../lib/device-binding.js';
import lookup from '../api/public/lookup.js';
import { preauthCookie } from './helpers/preauth-cookie.js';

test('lookup accepts copied Salla text and Arabic or Persian digits', () => {
  assert.equal(normalizeOrderNumber('طلب #١٩٤٨٢٠١١ من سلة'), '19482011');
  assert.equal(normalizeOrderNumber('  # ۱۹۴۸۲۰۱۱  '), '19482011');
  assert.equal(normalizeOrderNumber('رقم الطلب: 1948 2011'), '19482011');
});

test('restock email requires matching Salla phone digits before saving', async t => {
  for (const [key,value] of Object.entries({SUPABASE_URL:'https://database.example',SUPABASE_SERVICE_ROLE_KEY:'test-key',DEVICE_BINDING_SECRET:'test-secret'})) {
    const previous=process.env[key];process.env[key]=value;
    t.after(()=>previous===undefined?delete process.env[key]:process.env[key]=previous);
  }
  let verified=false, saved=null;
  t.mock.method(globalThis,'fetch',async (input,options={})=>{
    const path=new URL(input).pathname;
    if(path.endsWith('/check_lookup_failure_guard'))return Response.json({blocked:false});
    if(path.endsWith('/orders')){
      if(options.method==='PATCH'){saved=JSON.parse(options.body);return new Response(null,{status:204})}
      return Response.json([{id:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',status:'awaiting_restock',payment_status:'paid'}]);
    }
    if(path.endsWith('/verify_order_phone_last4')){
      const {p_last4}=JSON.parse(options.body);
      verified=p_last4==='4567';
      return Response.json({status:verified?'verified':'invalid',attempts_remaining:verified?3:2});
    }
    assert.fail('Unexpected database request: '+path);
  });
  const send=async phoneLast4=>{
    const reply={status(code){this.code=code;return this},setHeader(){return this},json(data){this.data=data;return this}};
    await lookup({method:'POST',query:{_route:'restock-notify'},headers:{host:'anime.advpro.app',origin:'https://anime.advpro.app'},
      socket:{remoteAddress:'192.0.2.21'},body:{orderNumber:'307023934',phoneLast4,email:'customer@example.com'}},reply);
    return reply;
  };
  assert.equal((await send('0000')).code,403);
  assert.equal(saved,null);
  assert.equal((await send('4567')).code,200);
  assert.equal(saved.reminder_email,'customer@example.com');
  assert.ok(saved.reminder_subscribed_at);
});

test('invoice and Salla IDs return only public order details without binding a device', async t => {
  for(const [key,value] of Object.entries({SUPABASE_URL:'https://database.example',
    SUPABASE_SERVICE_ROLE_KEY:'test-key',DEVICE_BINDING_SECRET:'test-secret'})) {
    const before=process.env[key];process.env[key]=value;
    t.after(()=>before===undefined?delete process.env[key]:process.env[key]=before);
  }
  const row={id:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',order_number:'307023934',
    tracking_token:'tracking-token-1234567890',service_type:'chatgpt',portal_type:'main',
    product_name:'باقة مميزة',status:'active',has_warranty:true,
    expires_at:new Date(Date.now()+86400000).toISOString()};
  const queries=[],patches=[];
  t.mock.method(globalThis,'fetch',async (input,options={})=>{
    const url=new URL(input),path=url.pathname;
    if(path.endsWith('/system_settings')) return Response.json([]);
    if(path.endsWith('/check_lookup_failure_guard')) return Response.json({blocked:false});
    if(path.endsWith('/orders')) {
      if(options.method==='PATCH') {patches.push(JSON.parse(options.body));return Response.json([]);}
      const filter=url.searchParams.get('or')||'';
      queries.push(filter);
      return Response.json(/reference_id\.eq\.307023934|salla_order_id\.eq\.987654321/.test(filter)?[row]:[]);
    }
    assert.fail('Unexpected database request: '+path);
  });
  const send=async value=>{
    const reply={status(code){this.code=code;return this},setHeader(){return this},json(data){this.data=data;return this}};
    await lookup({method:'POST',headers:{host:'advpro.app',origin:'https://advpro.app'},
      socket:{remoteAddress:'192.0.2.11'},body:{orderNumber:value}},reply);
    return reply;
  };
  for(const number of ['٣٠٧٠٢٣٩٣٤','987654321']) {
    const result=await send(number);
    assert.equal(result.code,200);
    assert.equal(result.data.order.order_number,'307023934');
    assert.equal(result.data.order.product_name,'باقة مميزة');
    assert.ok(!JSON.stringify(result.data).includes('account@example'));
    for(const privateKey of ['customer_phone','account_email','account_password','profile_name','profile_pin','locked_device_name']) {
      assert.equal(result.data.order[privateKey],undefined);
    }
  }
  assert.match(queries[0],/reference_id\.eq\.307023934/);
  assert.match(queries[1],/salla_order_id\.eq\.987654321/);
  assert.ok(patches.every(value=>!Object.hasOwn(value,'device_bind_token_hash')));
});

test('a known pending order opens details before fulfillment without binding a device', async t => {
  for (const [key,value] of Object.entries({SUPABASE_URL:'https://database.example',SUPABASE_SERVICE_ROLE_KEY:'test-key',DEVICE_BINDING_SECRET:'test-secret'})) {
    const previous=process.env[key];process.env[key]=value;
    t.after(()=>previous===undefined?delete process.env[key]:process.env[key]=previous);
  }
  const row={id:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',order_number:'307023934',tracking_token:null,
    service_type:'chatgpt',portal_type:'main',product_name:'باقة مميزة',status:'awaiting_restock',has_warranty:true};
  const patches=[];
  t.mock.method(globalThis,'fetch',async (input,options={})=>{
    const url=new URL(input);
    if(url.pathname.endsWith('/check_lookup_failure_guard'))return Response.json({blocked:false});
    if(url.pathname.endsWith('/system_settings'))return Response.json([]);
    if(url.pathname.endsWith('/orders')){
      if(options.method==='PATCH'){
        const change=JSON.parse(options.body);patches.push(change);
        if(change.tracking_token){row.tracking_token=change.tracking_token;return Response.json([{tracking_token:row.tracking_token}]);}
        return Response.json([]);
      }
      return Response.json([row]);
    }
    assert.fail('Unexpected request: '+url.pathname);
  });
  const response={status(code){this.code=code;return this},setHeader(){return this},json(data){this.data=data;return this}};
  await lookup({method:'POST',headers:{host:'advpro.app',origin:'https://advpro.app'},
    socket:{remoteAddress:'192.0.2.31'},body:{orderNumber:'307023934'}},response);
  assert.equal(response.code,200);
  assert.equal(response.data.order.status,'awaiting_restock');
  assert.match(response.data.redirectTo,/^\/lt_/);
  assert.match(row.tracking_token,/^[A-Za-z0-9_-]{32}$/);
  assert.ok(patches.every(change=>!Object.hasOwn(change,'device_bind_token_hash')));
  assert.ok(!JSON.stringify(response.data).includes(row.tracking_token));
});

test('device mismatch sends only safe summaries and transfer eligibility', async () => {
  const order = {
    order_number: '#19482011', locked_os_name: 'Windows 11', locked_device_name: 'owner@example.com',
    customer_phone: '0551234567', customer_email: 'owner@example.com', locked_device_fingerprint_hash: 'sensitive-hash',
    status: 'active', payment_status: 'paid', expires_at: new Date(Date.now() + 86400000).toISOString(),
    customer_device_resets_used: 0, cooldown_until: null,
  };
  let payload;
  const response = { status() { return this; }, setHeader() { return this; }, json(value) { payload = value; return value; } };
  await bindingError(response, order);
  assert.equal(payload.canTransfer, true);
  assert.equal(payload.transferRemaining, 1);
  assert.equal(payload.orderRef, '19482011');
  assert.equal(payload.trustedDeviceSummary, 'Windows 11');
  assert.equal(payload.currentDeviceSummary, 'جهازك الحالي');
  for (const secret of [order.customer_phone, order.customer_email, order.locked_device_fingerprint_hash]) assert.ok(!JSON.stringify(payload).includes(secret));
  order.customer_device_resets_used = 1;
  await bindingError(response, order);
  assert.equal(payload.canTransfer, false);
  assert.equal(payload.transferRemaining, 0);
});

test('public health checks the orders database without depending on mail or edge radar', async context => {
  for (const [key, value] of Object.entries({ SUPABASE_URL:'https://database.example', SUPABASE_SERVICE_ROLE_KEY:'test-key', DEVICE_BINDING_SECRET:'test-secret' })) {
    const previous = process.env[key];
    process.env[key] = value;
    context.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  context.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    if (url.pathname.endsWith('/orders')) return Response.json([{ id:'order' }]);
    assert.fail(`Unexpected health route: ${url.pathname}`);
  });
  const response = { status(code) { this.statusCode=code; return this; }, setHeader() { return this; }, json(data) { this.body=data; return this; } };
  await lookup({ method:'GET', headers:{ host:'advpro.app' }, query:{ _route:'health' } }, response);
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.status, 'ok');
  assert.deepEqual(response.body.components, { portal:'operational', database:'operational' });
  assert.deepEqual(Object.keys(response.body).sort(), ['checkedAt','components','status']);
});

test('fifth failed lookup returns a real 429 and Retry-After countdown', async context => {
  const environment = { SUPABASE_URL:'https://database.example', SUPABASE_SERVICE_ROLE_KEY:'test-key', DEVICE_BINDING_SECRET:'lookup-test-secret', SALLA_WEBHOOK_SECRET:'test-secret', SALLA_ACCESS_TOKEN:'test-token' };
  for (const [key, value] of Object.entries(environment)) {
    const previous = process.env[key];
    process.env[key] = value;
    context.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  let failures = 0;
  const lookupHashes = new Set();
  context.mock.method(globalThis, 'fetch', async (input, options = {}) => {
    const url = new URL(input);
    if (url.hostname === 'api.salla.dev') return url.pathname.endsWith('/orders')
      ? Response.json({ data:[] }) : Response.json({}, { status:404 });
    if (url.pathname.endsWith('/system_settings')) return Response.json([]);
    if (url.pathname.endsWith('/check_lookup_failure_guard')) {
      const body=JSON.parse(options.body);
      lookupHashes.add(body.p_ip_hash);
      if (body.p_record) failures++;
      return Response.json({blocked:failures>=5,retry_after:1800});
    }
    if (url.pathname.endsWith('/check_order_enumeration_limit')) return Response.json([{ allowed:true }]);
    if (url.pathname.endsWith('/orders')) return Response.json([]);
    if (url.pathname.endsWith('/admin_notifications')) return Response.json([]);
    assert.fail(`Unexpected route: ${url.pathname}`);
  });
  const submit = orderNumber => {
    const response = { headers:{}, status(code) { this.statusCode = code; return this; }, setHeader(key,value) { this.headers[key] = value; return this; }, json(data) { this.body = data; return this; } };
    return lookup({ method:'POST', headers:{ host:'advpro.app', cookie:preauthCookie() }, socket:{ remoteAddress:'192.0.2.10' }, body:{ orderNumber } }, response).then(() => response);
  };
  for (let attempt = 1; attempt < 5; attempt++) assert.equal((await submit(String(19482000 + attempt*100))).statusCode, 404);
  const blocked = await submit('19482500');
  assert.equal(blocked.statusCode, 429);
  assert.ok(Number(blocked.headers['Retry-After']) > 0);
  assert.equal(blocked.body.code, 'RATE_LIMITED');
  assert.equal((await submit('19482016')).statusCode, 429);
  assert.equal(lookupHashes.size, 1, 'different order numbers share the same IP lockout');
});

test('compact footer, four digit transfer, and information pages are built', async () => {
  const [home, lookupSource, progress, transfer, footer, status, privacy, terms, support] = await Promise.all([
    readFile(new URL('../public/home.html', import.meta.url), 'utf8'),
    readFile(new URL('../ui/single-order-home.html', import.meta.url), 'utf8'),
    readFile(new URL('../ui/order-progress.html', import.meta.url), 'utf8'),
    readFile(new URL('../lib/order-progress.js', import.meta.url), 'utf8'),
    readFile(new URL('../ui/lookup-footer.html', import.meta.url), 'utf8'),
    ...['status','privacy-security','terms-warranty','support'].map(name => readFile(new URL(`../public/${name}.html`, import.meta.url), 'utf8')),
  ]);
  assert.match(home, /\.single-card\[data-state=(?:"loading"|loading)\]/);
  assert.match(home, /id="lookupTracker"/);
  assert.match(home.split('<body>')[0], /\.portal-nav\s*\{/, 'lookup styles must load before the first paint');
  assert.match(lookupSource, /جاري فتح البوابة/);
  assert.match(progress, /data-device-compare/);
  assert.equal((progress.match(/data-transfer-digit/g) || []).length, 4);
  assert.match(transfer, /form\.requestSubmit\?\.\(\)/);
  assert.match(footer, /class="footer-row"/);
  assert.doesNotMatch(footer, /footer-grid|Visa|Apple Pay/);
  assert.match(status, /data-health-result/);
  assert.match(privacy, /id="privacy"/);
  assert.match(terms, /id="warranty"/);
  assert.match(support, /data-support-whatsapp/);
  for (const page of [status, privacy, terms, support]) {
    // The drawer imports only the content, so SVGs must render without the page CSS.
    for (const [svg] of page.matchAll(/<svg class="info-symbol"[^>]*>/g)) {
      assert.match(svg, /width="18" height="18"/);
      assert.match(svg, /fill="none"/);
      assert.match(svg, /stroke="(?:currentColor|#[a-f0-9]{6})"/i);
    }
    const sections = [...page.matchAll(/<section\b[^>]*>([\s\S]*?)<\/section>/g)];
    assert.ok(sections.length > 0);
    for (const [, content] of sections) {
      assert.match(content, /<span class="info-icon"><svg class="info-symbol"[^>]+aria-hidden="true"/);
    }
  }
  assert.match(status, /data-health-refresh><svg[^>]+class="info-symbol"/);
});
