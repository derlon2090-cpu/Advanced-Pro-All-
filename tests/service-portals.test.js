import test from 'node:test';
import {currentViewingPlatform,mountDeviceContext} from '../lib/crunchyroll-context.js';
import { isAdministrativeOrderBlock } from '../lib/subscription-renewal-client.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { isChatgptOrder, isCrunchyrollOrder, portalForOrder, wrongProductMessage } from '../lib/service-product.js';
import { normalizeOrderNumber } from '../lib/order-number.js';

test('strict service isolation rejects a mislabeled Gemini order', () => {
  const mislabeled = { service_type: 'crunchyroll', product_name: 'Google Gemini – رابط تفعيل عرض 18 شهرًا' };
  assert.equal(isCrunchyrollOrder(mislabeled), false);
  assert.equal(portalForOrder(mislabeled), 'https://advpro.app');
  assert.match(wrongProductMessage(mislabeled, 'Crunchyroll'), /Google Gemini/);
});

test('strict service isolation routes only matching products to their portals', () => {
  const crunchyroll = { service_type: 'crunchyroll', product_name: 'Crunchyroll Mega Fan' };
  const chatgpt = { service_type: 'chatgpt', product_name: 'ChatGPT Plus' };
  assert.equal(isCrunchyrollOrder(crunchyroll), true);
  assert.equal(isCrunchyrollOrder({ service_type:'crunchyroll', product_name:'كرانشي شهر' }), true);
  assert.equal(isCrunchyrollOrder({ service_type:'crunchyroll', product_name:'Crunchy Roll 30 days' }), true);
  assert.equal(isChatgptOrder(chatgpt), true);
  assert.equal(portalForOrder(crunchyroll, 'token_1234567890123456'), 'https://anime.advpro.app/token_1234567890123456');
  assert.equal(portalForOrder(chatgpt, 'token_1234567890123456'), 'https://gpt.advpro.app/token_1234567890123456');
});

test('customer portals display the verified device and hide pending credentials', async () => {
  const [crunchyroll, chatgpt, track, api] = await Promise.all([
    readFile(new URL('../ui/crunchyroll-portal.html', import.meta.url), 'utf8'),
    readFile(new URL('../ui/chatgpt-portal.html', import.meta.url), 'utf8'),
    readFile(new URL('../ui/order-track.html', import.meta.url), 'utf8'),
    readFile(new URL('../api/public/track.js', import.meta.url), 'utf8'),
  ]);
  for (const source of [crunchyroll, chatgpt, track]) {
    assert.match(source, /(?:الجهاز|جهاز التحكم) الموثّق/);
  }
  assert.doesNotMatch(crunchyroll, /id="resetAllowance"/);
  assert.match(crunchyroll, /id="primaryDeviceDescription"/);
  assert.doesNotMatch(crunchyroll, /id="returnToOrder"|العودة لتفاصيل الطلب|\$\('returnToOrder'\)/);
  const name = runInNewContext(crunchyroll.slice(crunchyroll.indexOf('    function currentViewingName('),crunchyroll.indexOf('    let deviceChoice = null;')) + '\ncurrentViewingName;');
  assert.equal(name({name:'كمبيوتر Windows 11 • Edge'}),'Windows 11');
  assert.equal(name({os:'Windows 11',browser:'Edge'}),'Windows 11');
  assert.doesNotMatch(crunchyroll, /deviceResetShortcut|deviceResetControls|selfResetForm/);
  assert.doesNotMatch(crunchyroll, /class="verified-device-card"/);
  assert.match(chatgpt, /1 \/ 1 موثّق/);
  assert.match(track, /id="transferLink" class="glass-option"/);
  assert.match(track, /\$\{transferRemaining\}\/1/);
  assert.match(crunchyroll, /deliveryPending/);
  assert.match(chatgpt, /pendingDelivery/);
  assert.match(api, /trusted_device/);
  assert.match(api, /fingerprintId/);
  assert.match(crunchyroll, /data-otp-panel data-state="locked"/);
  assert.match(crunchyroll, /جهاز المشاهدة المعتمد:/);
  assert.match(crunchyroll, /order-details-open \.clean-footer\{display:none!important\}/);
  assert.match(crunchyroll, /classList\.toggle\('order-details-open',details\)/);
});

test('customer portals use the current dark glass theme and dot-matrix hero', async () => {
  const files = [
    '../ui/single-order-home.html',
    '../ui/order-track.html',
    '../ui/crunchyroll-portal.html',
    '../ui/chatgpt-portal.html',
    '../ui/compensate-portal.html',
  ];
  const pages = await Promise.all(files.map(file => readFile(new URL(file, import.meta.url), 'utf8')));
  assert.match(pages[0], /#070a13/i);
  assert.match(pages[0], /linear-gradient\(to bottom,#f47521,#ea6916 62%,#cf5308\)/i);
  assert.match(pages[0], /radial-gradient\(rgba\(255,255,255,\.2\) 1px,transparent 1px\)/i);
  assert.match(pages[0], /background-size: 18px 18px/i);
  for (const page of pages.slice(1)) {
    assert.match(page, /#071a35/i);
    assert.match(page, /#c2410c 0%,\s*#ea580c 52%,\s*#f97316 100%/i);
    assert.match(page, /radial-gradient\(rgba\(255,\s*255,\s*255,\s*\.16\)\s*1\.5px,\s*transparent\s+1\.5px\)/i);
    assert.match(page, /background-size:\s*24px 24px/i);
  }
  const shell = await readFile(new URL('../ui/single-order-home-shell.html', import.meta.url), 'utf8');
  assert.doesNotMatch(shell, /النظام يعمل بكفاءة/);
});

test('service subdomain heroes use distinct responsive artwork without the health badge', async () => {
  const [anime, gpt, warranty, home, homeShell] = await Promise.all([
    readFile(new URL('../ui/crunchyroll-portal.html', import.meta.url), 'utf8'),
    readFile(new URL('../ui/chatgpt-portal.html', import.meta.url), 'utf8'),
    readFile(new URL('../ui/compensate-portal.html', import.meta.url), 'utf8'),
    readFile(new URL('../ui/single-order-home.html', import.meta.url), 'utf8'),
    readFile(new URL('../ui/single-order-home-shell.html', import.meta.url), 'utf8'),
  ]);
  for (const page of [anime, gpt, warranty]) {
    assert.doesNotMatch(page, /النظام يعمل بكفاءة|class="eyebrow"/);
    assert.match(page, /aria-hidden="true"/);
    assert.match(page, /@media\(max-width:/);
    assert.match(page, /background:#050a18/i);
    assert.match(page, /html,\.service-page,\.service-shell\{background:#071a35\}/i);
    assert.match(page, /class="service-page/);
    assert.match(page, /class="service-shell"/);
    assert.match(page, /border-radius:0/);
    assert.match(page, /margin:-96px auto/);
  }
  assert.match(anime, /class="hero-matrix"/);
  assert.doesNotMatch(anime, /class="hero-art/);
  for (const page of [gpt, warranty]) assert.match(page, /class="hero-art/);
  assert.match(gpt, /ai-art/);
  assert.match(warranty, /warranty-art/);
  assert.doesNotMatch(homeShell, /النظام يعمل بكفاءة/);
  assert.doesNotMatch(home, /class="hero-art/);
});

test('service portals offer a return to lookup only after entering the result view', async () => {
  const pages = await Promise.all([
    '../ui/crunchyroll-portal.html',
    '../ui/chatgpt-portal.html',
    '../ui/compensate-portal.html',
  ].map(file => readFile(new URL(file, import.meta.url), 'utf8')));
  for (const [index,page] of pages.entries()) {
    assert.match(page, /<\/p><button id="switchOrder" class="hero-switch-order" type="button" hidden>[^\n]*استعلام عن طلب آخر[^\n]*<\/button><\/div><\/section>/);
    if (index===0) {
      assert.match(page, /id="detailsMast"[^>]*hidden/);
      assert.match(page, /id="detailsSwitchOrder"/);
      assert.match(page, /\$\('detailsMast'\)\.hidden=!details/);
    } else assert.match(page, /\$\('switchOrder'\)\.hidden=(?:id|name)!=='(?:dashboard|result)'/);
    assert.match(page, /returnToOrderLookup\(/);
    assert.doesNotMatch(page, /flow-steps|flow-step|flowSteps/);
  }
});

test('Linux requires a choice, Android remains on the current device and no choice is auto-confirmed',async()=>{
  const page=await readFile(new URL('../ui/crunchyroll-portal.html',import.meta.url),'utf8');
  const start=page.indexOf("$('currentDeviceMode').onclick=");
  const elements={}, $=id=>elements[id]??={hidden:true,textContent:'Linux'};
  const ctx={$,currentViewingPlatform,navigator:{userAgent:'Mozilla/5.0 (X11; Linux x86_64)'},
    orderData:{order:{streaming_seat:{}}},renderSeat(){},updateDeviceConfirmButton(){},updatePortalSteps(){},
    chooseDevice(mode,category,label){ctx.deviceChoice={mode,category,label}}};
  runInNewContext(page.slice(start,page.indexOf('const picker=',start)),ctx);
  $('currentDeviceMode').onclick();
  assert.equal(ctx.deviceChoice,null);
  assert.equal(ctx.deviceChoiceConfirmed,false);
  assert.equal($('linuxPlatformChoice').hidden,false);
  $('selectAndroidApp').onclick();
  assert.deepEqual(ctx.deviceChoice,{mode:'current',category:'android',label:'Android',raw:'Android'});
  $('currentDeviceMode').onclick();$('selectLinuxDesktop').onclick();
  assert.equal(ctx.deviceChoice.category,'linux');
  ctx.navigator.userAgentData={platform:'Android'};
  $('currentDeviceMode').onclick();
  assert.equal(ctx.deviceChoice.category,'android');
  assert.equal(ctx.deviceChoiceConfirmed,false);
});

test('service and warranty forms wait for submission and verify only after a matching lookup', async () => {
  for (const [file, host, formId, messageId] of [
    ['chatgpt', 'gpt.advpro.app', 'lookupForm', 'lookupMessage'],
    ['crunchyroll', 'anime.advpro.app', 'accessForm', 'accessMessage'],
    ['compensate', 'warranty.advpro.app', 'orderForm', 'entryMessage'],
  ]) {
    const source = await readFile(new URL('../ui/' + file + '-portal.html', import.meta.url), 'utf8');
    const script = source.match(/<script type="module">([\s\S]*?)<\/script>/)[1].replace(/^\s*import .*;$/gm, '');
    const elements = new Map(), calls = [];
    const element = id => {
      if (!elements.has(id)) elements.set(id, {
        value: '', disabled: false, textContent: '', dataset: {}, classList: { toggle() {}, remove() {} },
        addEventListener(event, handler) { this['on' + event] = handler; },
        requestSubmit() { calls.push('automatic submission'); },
        toggleAttribute() {}, setAttribute() {}, removeAttribute() {},
      });
      return elements.get(id);
    };
    let status = 404;
    const clock = { now: 10000 };
    const session = new Map();
    runInNewContext(script, {
      navigator: {userAgent:'Mozilla/5.0 (Linux; Android 15)'},
      mountDeviceContext: (doc,nav)=>mountDeviceContext(doc,nav,async()=>null),
      matchMedia: () => ({ matches:false, addEventListener() {} }),
      Date: class extends Date { static now() { return clock.now; } },
      sessionStorage: { getItem: key => session.get(key) || null, setItem: (key, value) => session.set(key, value) },
      cleanOrder: normalizeOrderNumber, isAdministrativeOrderBlock, URLSearchParams, TypeError,
      ServiceIcon: order => order.service_type,
      document: { addEventListener(){}, getElementById: element, querySelector: selector => selector === '.hero-copy h1'
        ? { prepend: icon => assert.equal(icon, file) } : element(selector), querySelectorAll: () => [] },
      location: { hostname: host, pathname: '/', search: '?order=123456' },
      history: {state:null},
      localStorage: { getItem: () => 'browser-anchor' },
      requestAnimationFrame() {},
      setTimeout(callback, ms) { clock.now+=ms; callback(); },
      setOrderProgress(stage) { if (stage) calls.push(stage); },
      async openOrderDetails(options) {
        calls.push('verify');
        if (file === 'crunchyroll') {
          const tracker = element('crunchyLookupTracker');
          assert.equal(tracker.hidden, false);
          assert.equal(tracker.dataset.stage, 'device');
          await options.onVerified();
          assert.equal(tracker.dataset.stage, 'gate');
          assert.equal(tracker.hidden, false);
        }
        return true;
      },
      async fetch(_url, options) {
        calls.push(JSON.parse(options.body).orderNumber);
        const data = status === 404 ? { message: 'رقم الطلب غير مسجل' }
          : status === 409 ? { code: 'ORDER_PREPARING', message: 'طلبك مسجل وقيد التجهيز' }
            : { token: 'registered-tracking-token', trackingToken: 'registered-tracking-token', redirectTo: '/registered-tracking-token' };
        return { ok: status === 200, status, json: async () => data };
      },
    });
    if(file==='crunchyroll')assert.equal(element('entryOs').textContent,'Android');
    const input = element('orderNumber');
    assert.match(input.value, /123456$/);
    input.value = 'الفاتورة #١٢٣٤٥٧';
    input.oninput({ target: input });
    assert.deepEqual(calls, [], file);
    const submit = () => element(formId).onsubmit({ preventDefault() {} });
    await submit();
    assert.match(element(messageId).textContent, /غير مسجل/);
    assert.match(input.value, /123457$/, file);
    status = 409;
    if (file === 'crunchyroll') {
      await submit();
      assert.match(element(messageId).textContent, /ثانيتين/);
      assert.deepEqual(calls, ['search', '123457'], file);
      clock.now += 2100;
    }
    await submit();
    assert.match(element(messageId).textContent, /قيد التجهيز/);
    status = 200;
    clock.now += 2100;
    if (file === 'crunchyroll') {
      await submit();
      assert.match(element(messageId).textContent, /قيد التجهيز/);
      assert.deepEqual(calls, ['search', '123457', 'search', '123457'], file);
      clock.now += 15000;
    }
    await submit();
    assert.deepEqual(calls, ['search', '123457', 'search', '123457', 'search', '123457', 'verify'], file);
    if (file === 'crunchyroll') assert.equal(element(messageId).textContent,'');
  }
});

test('Crunchyroll shows the visitor country rather than the serving data center', async () => {
  const source = await readFile(new URL('../lib/network-country.js', import.meta.url), 'utf8');
  let trace = 'colo=MRS\r\nloc=SA\r\n';
  const { fetchNetworkCountry, networkCountryName, networkCountryBadge } = runInNewContext(
    source.replaceAll('export ', '') + '\n({ fetchNetworkCountry, networkCountryName, networkCountryBadge });',
    {
      AbortSignal, Intl,
      fetch: async (path, options) => {
        assert.equal(path, '/cdn-cgi/trace');
        assert.equal(options.cache, 'no-store');
        return { ok: true, text: async () => trace };
      },
    },
  );
  assert.equal(await fetchNetworkCountry(), 'SA');
  assert.equal(networkCountryName('SA'), 'المملكة العربية السعودية');
  assert.equal(networkCountryBadge('SA').flag, '🇸🇦');
  assert.equal(networkCountryBadge('SA').accent, '#35c46b');
  assert.equal(networkCountryBadge('FR').accent, '#739dff');
  assert.equal(networkCountryBadge('XX').accent, null);
  trace = 'colo=MRS\nloc=XX\n';
  assert.equal(await fetchNetworkCountry(), null);
  trace = 'colo=MRS\nloc=T1\n';
  assert.equal(await fetchNetworkCountry(), null);
});

test('Crunchyroll keeps only the OTP card and the legal consent', async () => {
  const source = await readFile(new URL('../ui/crunchyroll-portal.html', import.meta.url), 'utf8');
  assert.match(source, /data-otp-panel data-state="locked"/);
  assert.match(source, /فتح الخزنة والموافقة على الإقرار/);
  assert.doesNotMatch(source,/data-reset-confirm/);
  assert.match(source,/data-login-record/);
  assert.doesNotMatch(source, /id="approvalCard"|deviceResetShortcut|deviceResetControls|selfResetForm/);
  assert.doesNotMatch(source, /التفعيل الفوري والموافقة الحية|تعذر تحديث حالة الموافقة|تحديث حالة الموافقة/);
});

test('Crunchyroll finishes the progress bar only after the prepared portal is ready', async () => {
  const source = await readFile(new URL('../ui/crunchyroll-portal.html', import.meta.url), 'utf8');
  const start = source.indexOf('    let lookupStageStarted');
  const end = source.indexOf("    $('restockNoticeForm').onsubmit",start);
  const rows = Array.from({length:3},()=>({querySelector:()=>({})}));
  const tracker = {dataset:{},querySelector:key=>rows[['match','device','gate'].findIndex(step=>key.includes(step))]};
  const entry = {dataset:{}};
  let now=0;
  const {setLookupStage,completeLookup}=runInNewContext(source.slice(start,end)+'\n({setLookupStage,completeLookup})',{
    $: id=>id==='crunchyLookupTracker'?tracker:id==='entry'?entry:{}, Date:{now:()=>now},
    setTimeout(fn,ms){now+=ms;fn();}
  });
  for(const [index,stage] of ['loading','device','gate'].entries()){
    setLookupStage(stage);
    assert.equal(entry.dataset.lookupStage,stage);
    assert.equal(tracker.hidden,false);
    assert.equal(rows[index].className,'active');
    assert.equal(rows.filter(row=>row.className==='done').length,index);
  }
  now+=1800;
  assert.equal(tracker.dataset.stage,'gate');
  const readyAt=now;
  await completeLookup();
  assert.equal(tracker.hidden,false);
  assert.equal(tracker.dataset.stage,'success');
  assert.equal(entry.dataset.lookupStage,'success');
  assert.ok(rows.every(row=>row.className==='done'));
  assert.ok(now-readyAt>=800);
  setLookupStage('idle');
  assert.equal(entry.dataset.lookupStage,'idle');
  assert.equal(tracker.hidden,true);
});

test('Crunchyroll order sessions expire after 15 minutes across reloads, restored tabs and new lookups', async () => {
  const source = await readFile(new URL('../lib/crunchyroll-session.js', import.meta.url),'utf8');
  const stored = new Map(), history = {state:null,replaceState(value){this.state=value}};
  let now=1000000, next, expired=0;
  const document=new EventTarget(), window=new EventTarget();
  const session = runInNewContext(source.replace('export async function','async function')+'\norderSession;', {
    history,document,window,crypto,TextEncoder,Date:{now:()=>now},
    localStorage:{getItem:key=>stored.get(key)??null,setItem:(key,value)=>stored.set(key,value)},
    setTimeout(fn,ms){next={fn,ms};return 1},clearTimeout(){next=null}
  });
  const expire=()=>expired++;
  const first=await session('order-a');
  const stop=first.watch(expire);
  assert.equal(next.ms,900000);
  stop();
  const oldTab=history.state;
  now+=500;
  (await session('order-a')).watch(expire,true)();
  history.state=oldTab;
  now+=898500;
  const refreshed=await session('order-a');
  refreshed.watch(expire);
  assert.equal(next.ms,1000);
  assert.equal([...stored.values()][0],'1900500');
  now+=1000;
  window.dispatchEvent(new Event('pageshow'));
  assert.equal(expired,1);
  assert.equal(next,null);
  history.state=null;
  assert.equal((await session('order-a')).expired(),false);
  now+=500;
  assert.equal((await session('order-b')).expired(),false);
  const reopened=await session('order-a');
  assert.equal(reopened.expired(),true);
  reopened.watch(expire,true);
  assert.equal(next.ms,900000);
  now+=900000;
  next.fn();
  assert.equal(expired,2);
  assert.doesNotMatch(JSON.stringify([...stored]),/order-a/);
});

test('Crunchyroll opens without polling a legacy mailbox before consent', async () => {
  const source = await readFile(new URL('../ui/crunchyroll-portal.html', import.meta.url), 'utf8');
  const start = source.indexOf('    let stopOrderSession=');
  const end = source.indexOf('    function renderOrderNumber(', start);
  assert.ok(start > 0 && end > start);
  assert.match(source, /<section id="sessionActivity" data-event-refresh aria-label="سجل الجلسة"><\/section>/);
  assert.match(source, /mountSessionLog\(\$\('sessionActivity'\), token, order\.id\)/);
  assert.doesNotMatch(source, /<details id="sessionActivity"/);
  const events = [];
  const payload = { order: { device_verified: true, service_type: 'crunchyroll' } };
  const openPortal = runInNewContext(source.slice(start, end) + '\nopenPortal;', {
    token: 'fixture-token', resumeOrderDetails: async () => payload,
    orderSession: async () => ({expired:()=>false,watch:()=>()=>{}}),
    isCrunchyrollOrder: () => true, saveVerifiedResume: async () => {},
    fetchOrderRequest: async () => { throw new Error('Network request before consent'); },
    renderDashboard: () => events.push('render'),
    mountCustomerSecurityLog: () => {}, document: {
      querySelector: () => null,
      documentElement: { classList: { remove: name => events.push('remove ' + name) } },
    },
    $: () => ({ querySelector: () => null }),
    show: view => events.push('show ' + view), confirmOrderOpened: () => {},
    setOrderProgress: () => {},
  });
  const opening = openPortal(() => events.push('lookup complete'));
  await new Promise(resolve => setImmediate(resolve));
  await opening;
  assert.deepEqual(events, ['render', 'lookup complete', 'show dashboard', 'remove opening-order']);
});
