import test from 'node:test';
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
  assert.match(crunchyroll, /id="resetAllowance" dir="ltr"/);
  assert.match(crunchyroll, /id="primaryDeviceDescription"/);
  assert.doesNotMatch(crunchyroll, /id="returnToOrder"|العودة لتفاصيل الطلب|\$\('returnToOrder'\)/);
  const name = runInNewContext(crunchyroll.slice(crunchyroll.indexOf('    function currentViewingName('),crunchyroll.indexOf('    let deviceChoice = null;')) + '\ncurrentViewingName;');
  assert.equal(name({name:'كمبيوتر Windows 11 • Edge'}),'Windows 11');
  assert.equal(name({os:'Windows 11',browser:'Edge'}),'Windows 11');
  assert.match(crunchyroll, /id="deviceResetShortcut"[^>]+aria-controls="deviceResetControls"/);
  assert.doesNotMatch(crunchyroll, /class="verified-device-card"/);
  assert.match(chatgpt, /1 \/ 1 موثّق/);
  assert.match(track, /class="trusted-device-count">فرصة النقل .*\$\{transferCount\}/);
  assert.match(track, /\$\{transferRemaining\}\/1/);
  assert.match(crunchyroll, /deliveryPending/);
  assert.match(chatgpt, /pendingDelivery/);
  assert.match(api, /trusted_device/);
  assert.match(api, /fingerprintId/);
  assert.match(crunchyroll, /mailMatchHint/);
  assert.match(crunchyroll, /id="matchedDeviceLabel"/);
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
        value: '', disabled: false, textContent: '', classList: { toggle() {}, remove() {} },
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
      Date: class extends Date { static now() { return clock.now; } },
      sessionStorage: { getItem: key => session.get(key) || null, setItem: (key, value) => session.set(key, value) },
      cleanOrder: normalizeOrderNumber, isAdministrativeOrderBlock, URLSearchParams, TypeError,
      ServiceIcon: order => order.service_type,
      document: { getElementById: element, querySelector: selector => selector === '.hero-copy h1'
        ? { prepend: icon => assert.equal(icon, file) } : element(selector), querySelectorAll: () => [] },
      location: { hostname: host, pathname: '/', search: '?order=123456' },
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

test('Crunchyroll displays the matched approval only while its window is valid', async () => {
  const source = await readFile(new URL('../ui/crunchyroll-portal.html', import.meta.url), 'utf8');
  const elements = new Map(), styles = new Set(), opened = [];
  let alerts = 0;
  const makeElement = () => ({ hidden: true, textContent: '', append() {}, classList: { add() {}, remove() {} } });
  const element = key => { if (!elements.has(key)) elements.set(key, makeElement()); return elements.get(key); };
  const preview = element('featured');
  preview.closest = () => ({ classList: { add: value => styles.add(value), remove: value => styles.delete(value) } });
  const orderData = { order: { approval_once: { expiresAt: new Date(Date.now() + 60_000).toISOString() } } };
  const code = source.slice(source.indexOf('    function renderMessages(data)'), source.indexOf('    function showScreenAlert(result)'));
  const render = runInNewContext(code + '\nrenderMessages;', {
    $: element, orderData, approvalArrived: false, approvalNow: Date.now, openApprovedLink: id => opened.push(id),
    document: { createElement: makeElement }, window: { matchMedia: () => ({ matches: false }) },
    notifyApprovalArrival: () => alerts++,
    networkCountryName: () => 'السعودية', relative: () => 'الآن',
  });
  const payload = { featured: { canOpen: true }, matchedLocation: 'SA',
    messages: [{ id: 'matched-message', deviceLabel: 'Samsung Smart TV' }] };
  render(payload);
  assert.equal(preview.hidden, false);
  assert.equal(styles.has('is-arrived'), true);
  assert.equal(element('matchedDeviceLabel').textContent, 'Samsung Smart TV');
  assert.match(element('matchedDeviceLocation').textContent, /السعودية.*مطابق/);
  element('featureAction').onclick();
  assert.deepEqual(opened, ['matched-message']);
  render(payload);
  assert.equal(alerts, 1);
  orderData.order.approval_once.expiresAt = new Date(Date.now() - 1).toISOString();
  render(payload);
  assert.equal(preview.hidden, true);
  assert.equal(styles.has('is-arrived'), false);
  assert.equal(element('featureAction').onclick, null);
});

test('Crunchyroll toggles the approved-device drawer and consumes the server reset allowance', async () => {
  const source = await readFile(new URL('../ui/crunchyroll-portal.html', import.meta.url), 'utf8');
  const fields = new Map(), focused = [], requests = [];
  const field = id => {
    if (!fields.has(id)) fields.set(id, { hidden: true, disabled: false, querySelector: () => field('allowance'),
      setAttribute(name, value) { this[name] = value; }, focus: () => focused.push(id) });
    return fields.get(id);
  };
  const start = source.indexOf('    let resetInProgress = false;');
  const end = source.indexOf('    function renderViolations', start);
  const submitStart = source.indexOf("    $('selfResetForm').onsubmit =");
  const submitEnd = source.indexOf("    document.querySelector('[data-quick-rating]')", submitStart);
  const order = { streaming_seat: { category: 'tv', verified: true, available: true },
    approval_once: { consumed: true }, same_device_reset: { used: 0, limit: 1 } };
  let finishReset;
  const render = runInNewContext(source.slice(start, end) + source.slice(submitStart, submitEnd) + '\nrenderResetControls;', {
    $: field, orderData: { order }, token: 'fixture-order', expiredView: false,
    seatRequest: (route, body) => { requests.push([route, body.phoneLast4]); return new Promise(resolve => { finishReset = resolve; }); },
    selectedSeatMode: 'trusted', deviceChoiceConfirmed: true, vaultConfirmedAt: 1, autoTimer: null,
    approvalWindowState: {}, approvalWindowSync: null, inboxRequest: null,
    clearInterval() {}, clearApproval() {}, renderApprovalState() {}, updatePortalSteps() {},
    fetchOrder: async () => ({ order }), renderDashboard() {},
  });
  render({ ...order, same_device_reset: { used: 0, limit: 2 } });
  assert.equal(field('allowance').textContent, '2/2');
  render({ ...order, streaming_seat: null });
  assert.equal(field('deviceResetShortcut').hidden, true);
  render(order);
  assert.equal(field('allowance').textContent, '1/1');
  assert.equal(field('deviceResetControls').hidden, true);
  field('deviceResetShortcut').onclick();
  assert.equal(field('deviceResetControls').hidden, false);
  assert.equal(field('deviceResetShortcut').hidden, false);
  assert.equal(field('resetShortcutArrow').textContent, '⌃');
  field('deviceResetShortcut').onclick();
  assert.equal(field('deviceResetControls').hidden, true);
  assert.equal(field('resetShortcutArrow').textContent, '⌄');
  field('deviceResetShortcut').onclick();
  field('resetPhoneLast4').value = '1234';
  const event = { preventDefault() {} };
  const submission = field('selfResetForm').onsubmit(event);
  await field('selfResetForm').onsubmit(event);
  assert.deepEqual(requests, [['reset-screen', '1234']]);
  assert.equal(field('selfResetButton').textContent, 'جارٍ التصفير…');
  finishReset({ resetUsed: 1 });
  await submission;
  assert.equal(field('deviceResetControls').hidden, true);
  assert.equal(field('deviceResetShortcut').disabled, true);
  assert.equal(field('allowance').textContent, '0/1');
  assert.equal(focused.at(-1), 'approvalCard');
  field('deviceResetShortcut').onclick();
  assert.equal(field('deviceResetControls').hidden, true);
});

test('Crunchyroll shows the delayed and expired recovery UI using server window times', async () => {
  const source = await readFile(new URL('../ui/crunchyroll-portal.html', import.meta.url), 'utf8');
  const start = source.indexOf('    function paintApprovalWindow()');
  const end = source.indexOf('    function applyApprovalWindow', start);
  const fields = new Map(), calls = [];
  const field = id => { if (!fields.has(id)) fields.set(id, { classList: { toggle() {} } }); return fields.get(id); };
  const now = Date.now();
  const state = { status: 'ready', expiresAt: new Date(now + 299000).toISOString() };
  assert.doesNotMatch(source, /id="messages"|id="approvalConsumed"|class="inbox-toolbar"/);
  const paint = runInNewContext(source.slice(start, end) + '\npaintApprovalWindow;', {
    $: field, approvalWindowState: state, approvalNow: () => now, approvalArrived: false,
    expiredView: false, autoTimer: 1, inboxRequest: null, lastManualCheck: 0, approvalWindowSync: null, vaultConfirmedAt: 0, deviceChoiceConfirmed: false,
    isWindowLive: current => ['waiting', 'arrived'].includes(current.status),
    dismissedDelayFor: '', auditedDelayFor: '', requestingReopen: false,
    expiredWindow: current => current.status.startsWith('expired') || current.status === 'exhausted',
    syncApprovalWindow: () => calls.push('delay'),
    orderData: { order: { order_number: '33', streaming_seat: { name: 'Samsung Smart TV', available: true } }, actions: { supportWhatsapp: '966500000000' } },
  });
  paint();
  assert.match(field('inboxStatus').textContent, /الخطوة الأولى/);
  assert.equal(field('refreshButton').hidden, true);
  state.status = 'waiting';
  paint();
  paint();
  assert.equal(field('approvalAction').hidden, true);
  assert.equal(field('approvalCountdown').hidden, false);
  assert.equal(field('approvalDelay').hidden, false);
  assert.deepEqual(calls, ['delay']);
  state.status = 'expired_empty';
  state.retryAt = new Date(now + 60000).toISOString();
  state.emptyRemaining = 2;
  paint();
  assert.equal(field('inboxStatus').hidden, true);
  assert.equal(field('approvalCountdown').hidden, true);
  assert.equal(field('approvalRecovery').hidden, false);
  assert.equal(field('approvalDelay').hidden, true);
  assert.equal(field('reopenApprovalWindow').disabled, true);
  state.retryAt = new Date(now - 1000).toISOString();
  paint();
  assert.equal(field('reopenApprovalWindow').disabled, false);
  assert.match(field('reopenApprovalWindow').textContent, /2\/2/);
  state.status = 'exhausted';
  paint();
  assert.equal(field('reopenApprovalWindow').hidden, true);
  assert.equal(field('approvalSupport').hidden, false);
  assert.match(new URL(field('approvalSupport').href).searchParams.get('text'), /33[\s\S]*Samsung Smart TV/);
  state.status = 'link_opened';
  paint();
  assert.match(field('inboxStatus').textContent, /فُتح رابط الموافقة الرسمي/);
  assert.equal(field('approvalRecovery').hidden, true);
  assert.equal(field('refreshButton').hidden, true);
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

test('Crunchyroll resolves step three and its session history before showing an order', async () => {
  const source = await readFile(new URL('../ui/crunchyroll-portal.html', import.meta.url), 'utf8');
  const start = source.indexOf('    async function openPortal(beforeReveal)');
  const end = source.indexOf('    function renderOrderNumber(', start);
  assert.ok(start > 0 && end > start);
  assert.match(source, /<section id="sessionActivity" aria-label="سجل الجلسة"><\/section>/);
  assert.match(source, /mountSessionLog\(\$\('sessionActivity'\), token, order\.id\)/);
  assert.doesNotMatch(source, /<details id="sessionActivity"/);
  const events = [];
  let resolveStatus;
  const statusResponse = new Promise(resolve => { resolveStatus = resolve; });
  const payload = { order: { device_verified: true, service_type: 'crunchyroll' } };
  const openPortal = runInNewContext(source.slice(start, end) + '\nopenPortal;', {
    token: 'fixture-token', resumeOrderDetails: async () => payload,
    isCrunchyrollOrder: () => true, saveVerifiedResume: async () => {},
    bindingHeaders: async () => ({}), fetchOrderRequest: async url => {
      events.push(url.includes('window-status') ? 'status request' : 'message request');
      return url.includes('window-status') ? statusResponse : { ok: true, json: async () => ({ featured: { code: '123456' } }) };
    },
    renderDashboard: () => events.push('render'), applyApprovalWindow: () => events.push('apply'),
    renderMessages: () => events.push('messages'), updatePortalSteps: () => {},
    mountCustomerSecurityLog: () => {}, document: { querySelector: () => null },
    $: id => id === 'dashboard' ? { querySelector: () => null } : id === 'featured' ? { hidden: false } : {},
    show: view => events.push('show ' + view), confirmOrderOpened: () => {},
    syncApprovalWindow: () => {}, setOrderProgress: () => {},
    AbortSignal, Date, Number, encodeURIComponent,
  });
  const opening = openPortal(() => events.push('lookup complete'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ['status request']);
  resolveStatus({ ok: true, json: async () => ({ status: 'arrived', matchedMessageId: 'mail-1', serverNow: new Date().toISOString() }) });
  await opening;
  assert.deepEqual(events, ['status request', 'message request', 'render', 'apply', 'messages', 'lookup complete', 'show dashboard']);
});
