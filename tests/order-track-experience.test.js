import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { normalizeOrderNumber } from '../lib/order-number.js';
import { headScriptText } from './helpers/built-scripts.js';

test('order tracking uses the split brand layout and explicit lifecycle labels', async () => {
  const source = await readFile(new URL('../ui/order-track.html', import.meta.url), 'utf8');
  assert.match(source, /linear-gradient\(135deg, #c2410c 0%, #ea580c 52%, #f97316 100%\)/);
  assert.match(source, /حالة الطلب: سارٍ ✓/);
  assert.match(source, /حالة الطلب: تحت المراجعة والتجهيز ⏳/);
  assert.match(source, /حالة الطلب: منتهي/);
  assert.match(source, /الوقت المتوقع للتسليم والتفعيل/);
  assert.match(source, /defaultDeliveryEstimate/);
  assert.match(source, /setTimeout\(async \(\) => \{\s+try \{\s+const payload = await loadOrder\(displayedToken\);\s+if \(token === displayedToken\) render\(payload\)/);
  assert.match(source, /بداية السريان/);
  assert.match(source, /الجهاز الموثّق/);
  assert.match(source, /order-info-grid/);
  assert.match(source, /grid-template-columns:repeat\(3,minmax\(0,1fr\)\)/);
  assert.match(source, /referral-title-row/);
  assert.doesNotMatch(source, /أصدقاء مكتملين/);
});

test('order details use the unified active-state rules and premium card hierarchy', async () => {
  const source = await readFile(new URL('../ui/order-track.html', import.meta.url), 'utf8');
  assert.match(source, /order\.activated_at \|\| order\.starts_at/);
  assert.match(source, /order\.days_remaining \?\? order\.remaining_days/);
  assert.match(source, /const deliveryCard = !state\.active && !state\.expired/);
  assert.match(source, /const policyCard = points\.length \?/);
  assert.match(source, /const infoGrid = .*accountCard\+statusCard.*order-side-stack.*trustedDeviceCard\+reminderCard/);
  assert.match(source, /const loyaltyGrid = .*referralCard\+reviewCard/);
  assert.match(source, /const quickActions = .*quick-action-dock/);
  assert.doesNotMatch(source, /class="support-action"|تواصل مع الدعم الفني/);
  assert.match(source, /class="dashboard-footer"[\s\S]*?\$\{quickActions\}/);
  assert.match(source, /progress-ring/);
  assert.match(source, /reviewExtra.*hidden/);
  assert.match(source, /نسخ الرقم'\)/);
  assert.match(source, /تم النسخ ✓/);
  assert.doesNotMatch(source, /نسخ الرقم ⧉'\)/);
  assert.equal((source.match(/>تفاصيل اشتراكك</g) || []).length, 1);
  assert.match(source, /@keyframes fadeInUp/);
  assert.match(source, /@keyframes serviceShimmer/);
  assert.match(source, /prefers-reduced-motion:reduce/);
});

test('order tracking verifies automatically and opens details behind the verified session', async () => {
  const source = await readFile(new URL('../ui/order-track.html', import.meta.url), 'utf8');
  assert.match(source, /await previewOrder\(token\);\s+await showOrder\(\)/);
  assert.match(source, /const resumed = await resumeOrderDetails\(token, orderEndpoint\(token\)\);\s+if \(resumed\) \{\s+await loadVerifiedOrder\(false/);
  assert.match(source, /const verifiedToken = await verifyOrderDevice\([\s\S]*?\);\s+if \(!verifiedToken\) return;\s+token = verifiedToken;\s+await loadVerifiedOrder\(true\)/);
  assert.doesNotMatch(source, /ackCheckbox|stageAckCheckbox|confirmOrderFound|journey-stepper|journey-step/);
  assert.match(source, /confirmed \? await revealVerified\(loadOrder\)/);
  assert.match(source, /retryOrderDetails/);
  assert.match(source, /const upsellCard = offer\?\.url/);
  assert.match(source, /\.track-night \.order-wrap \{ transform:none; \}/);
  assert.doesNotMatch(source, /translateY\(-(?:48|58)px\)/);
});

test('switching orders returns to the source portal using a known portal identifier', async () => {
  const source = await readFile(new URL('../ui/order-track.html', import.meta.url), 'utf8');
  const progress = await readFile(new URL('../lib/order-progress.js', import.meta.url), 'utf8');
  assert.match(source, /استعلام عن طلب آخر/);
  assert.match(source, /if \(event\.target\.closest\('#switchOrder'\)\) returnToOrderLookup\(\)/);
  assert.doesNotMatch(source, /anotherOrderForm|anotherOrderNumber/);
  assert.match(progress, /url\.searchParams\.set\('from', source\)/);
  assert.match(progress, /lookupHosts\.get\(new URL\(location\.href\)\.searchParams\.get\('from'\)\)/);
});

test('device verification still requires server approval when the progress card is absent', async () => {
  const source = await readFile(new URL('../lib/order-progress.js', import.meta.url), 'utf8');
  const dataset = { orderProgress: 'search' };
  let allowed = true;
  const requests = [];
  const savedAnchors = [];
  const verify = runInNewContext(
    source.replace(/^import .*;$/gm, '').replaceAll('export ', '') + '\nverifyOrderDevice;',
    {
      document: { documentElement: { dataset }, getElementById: () => null },
      navigator: { userAgent: 'Chrome' },
      window: { addEventListener() {} },
      AbortSignal,
      setTimeout,
      clearTimeout,
      officialHosts: {},
      isInAppBrowser: () => false,
      collectDeviceDna: async () => ({ deviceName: 'Test device' }),
      getBindAnchor: async () => null,
      saveBindAnchor: async (...args) => savedAnchors.push(args),
      fetch: async (url, options) => {
        const { action } = JSON.parse(options.body);
        requests.push([url, action]);
        if (action === 'challenge') return { ok: true, json: async () => ({ challenge: 'test-challenge' }) };
        return { ok: allowed, status: allowed ? 200 : 403, json: async () => ({ allowed, trackingToken: 'canonical-token-123456', bindAnchor: 'saved-device-anchor', message: 'Device mismatch' }) };
      },
    },
  );
  assert.equal(await verify({ token: 'test-token' }), 'canonical-token-123456');
  assert.deepEqual(savedAnchors, [['canonical-token-123456', 'saved-device-anchor']]);
  assert.equal(dataset.orderProgress, undefined);
  allowed = false;
  await assert.rejects(verify({ token: 'test-token' }), /Device mismatch/);
  assert.deepEqual(requests.map(([, action]) => action), ['challenge', 'verify', 'challenge', 'verify']);
});

test('service lookup keeps the current document until the verified details render', async () => {
  const source = await readFile(new URL('../lib/order-progress.js', import.meta.url), 'utf8');
  const token = 'initial-tracking-token';
  const verifiedToken = 'canonical-tracking-token';
  const proof = '1234567890.' + 'a'.repeat(64);
  const dataset = { orderProgress: 'search' };
  const routes = [];
  const open = runInNewContext(
    source.replace(/^import .*;$/gm, '').replaceAll('export ', '') + '\nopenOrderDetails;',
    {
      document: { documentElement: { dataset }, getElementById: () => ({}) },
      navigator: { userAgent: 'Chrome' }, window: { addEventListener() {} },
      location: { origin: 'https://anime.advpro.app', assign: () => assert.fail('Unexpected document navigation') },
      history: { pushState: (_state, _title, url) => routes.push(url.href) },
      URL, AbortSignal, setTimeout, clearTimeout, officialHosts: {}, isInAppBrowser: () => false,
      collectDeviceDna: async () => ({}), getBindAnchor: async () => null,
      fetch: async (_url, options) => {
        const { action } = JSON.parse(options.body);
        assert.equal(dataset.orderProgress, 'verify');
        const data = action === 'challenge' ? { challenge: 'fixture' } : { allowed: true, proof, trackingToken: verifiedToken };
        return { ok: true, json: async () => data };
      },
    },
  );
  assert.equal(await open({ token, destination: '/' + token, onOpenHere: async current => {
    assert.equal(current, verifiedToken);
    assert.equal(dataset.orderProgress, 'details');
  } }), true);
  assert.deepEqual(routes, ['https://anime.advpro.app/' + verifiedToken + '#open=' + proof]);
});

test('order handoff uses an existing device binding and recovers from a failed proof request', async () => {
  const source = await readFile(new URL('../lib/order-progress.js', import.meta.url), 'utf8');
  const proof = '1234567890.' + 'a'.repeat(64);
  const requests = [], saved = [];
  let anchor = 'bound-anchor';
  let responseFor = () => ({ ok: true, status: 200, json: async () => ({ order: { device_verified: true } }) });
  const resume = runInNewContext(
    source.replace(/^import .*;$/gm, '').replaceAll('export ', '') + '\nresumeOrderDetails;',
    {
      document: { documentElement: { dataset: {} }, getElementById: () => null },
      navigator: { userAgent: 'Chrome' },
      window: { addEventListener() {} },
      location: { href: 'https://advpro.app/track/example#open=' + proof, hash: '#open=' + proof },
      history: { state: null, replaceState() {} },
      URL,
      AbortSignal,
      officialHosts: {},
      isInAppBrowser: () => false,
      getBindAnchor: async () => anchor,
      saveBindAnchor: async (...args) => saved.push(args),
      expiryError: (data, fallback) => Object.assign(new Error(data.message || fallback), { data }),
      fetch: async (url, options) => { requests.push(options.headers); return responseFor(url, options); },
    },
  );
  const endpoint = '/api/public/track?token=canonical-token-123456';
  assert.equal((await resume('canonical-token-123456', endpoint)).order.device_verified, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]['x-device-bind-anchor'], 'bound-anchor');
  assert.equal(requests[0]['x-order-details-proof'], undefined);

  requests.length = 0;
  anchor = '';
  responseFor = () => ({ ok: false, status: 500, json: async () => { throw new Error('HTML response'); } });
  assert.equal(await resume('canonical-token-123456', endpoint), null);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]['x-order-details-proof'], proof);

  requests.length = 0;
  responseFor = () => ({ ok: true, status: 200, headers: { get: () => 'recovered-anchor' }, json: async () => ({ order: { device_verified: true } }) });
  assert.equal((await resume('canonical-token-123456', endpoint)).order.device_verified, true);
  assert.deepEqual(saved, [['canonical-token-123456', 'recovered-anchor']]);
});

test('the shared card offers a transfer only when the verifier reports an unused opportunity', async () => {
  const source = await readFile(new URL('../lib/order-progress.js', import.meta.url), 'utf8');
  const markup = await readFile(new URL('../ui/order-progress.html', import.meta.url), 'utf8');
  const fields = new Map([...markup.matchAll(/\b(data-[\w-]+)/g)].map(([, name]) => [`[${name}]`, {
    focus() {},
    toggleAttribute(name, value) { this[name] = value; },
  }]));
  const form = fields.get('[data-device-transfer]');
  const used = fields.get('[data-transfer-used]');
  const authorized = fields.get('[data-authorized-device]');
  const browser = fields.get('[data-authorized-browser]');
  const otherOrder = fields.get('[data-verification-other]');
  const formButton = { disabled: false };
  const formExplanation = { textContent: '' };
  form.querySelector = selector => selector === 'p' ? formExplanation : formButton;
  const posts = [];
  const requestMismatchAction = runInNewContext(
    source.replace(/^import .*;$/gm, '').replaceAll('export ', '') + '\nrequestMismatchAction;',
    {
      document: { documentElement: { dataset: {} }, getElementById: () => ({ querySelector: selector => fields.get(selector) }) },
      navigator: { userAgent: 'Chrome' },
      window: { addEventListener() {} },
      officialHosts: {},
      isInAppBrowser: () => false,
      getBindAnchor: async () => null,
      AbortSignal,
      fetch: async (url, options) => {
        const body = JSON.parse(options.body);
        posts.push([url, body]);
        return { ok: true, json: async () => body.action === 'challenge' ? { challenge: 'fresh-challenge' } : { allowed: true } };
      },
    },
  );
  const mismatch = { code: 'DEVICE_MISMATCH', verified_device: { device: 'Linux', browser: 'Chrome' }, resets_used: 0, resets_limit: 1 };
  const context = { token: 'tracking-token', dna: { browserDna: 'device-dna' }, handoff: true };
  const transfer = requestMismatchAction({ ...mismatch, can_reset_device: true }, context);
  assert.equal(authorized.textContent, 'Linux');
  assert.equal(browser.textContent, 'Chrome');
  assert.equal(form.hidden, false);
  assert.equal(used.hidden, true);
  fields.get('[data-transfer-proof]').value = '9944';
  fields.get('[data-transfer-confirm]').checked = true;
  await form.onsubmit({ preventDefault() {} });
  assert.equal((await transfer).allowed, true);
  assert.equal(posts[1][0], '/api/public/orders/reset-device');
  assert.equal(posts[1][1].verificationInput, '9944');
  assert.equal(posts[1][1].transferConfirmed, true);
  assert.equal(posts[1][1].challenge, 'fresh-challenge');
  const firstClaim = requestMismatchAction({ code: 'FIRST_BIND_PHONE_REQUIRED' }, context);
  assert.equal(form.hidden, false);
  assert.equal(fields.get('[data-transfer-confirm-row]').hidden, true);
  assert.equal(fields.get('[data-transfer-confirm]').required, false);
  assert.equal(formExplanation.textContent.includes('فرصة نقل'), false);
  fields.get('[data-transfer-proof]').value = '9944';
  await form.onsubmit({ preventDefault() {} });
  assert.equal((await firstClaim).allowed, true);
  assert.equal(posts.at(-1)[0], '/api/public/verify-device');
  assert.equal(posts.at(-1)[1].phoneLast4, '9944');
  const exhausted = requestMismatchAction({ ...mismatch, verified_device: undefined, resets_used: 1, can_reset_device: false }, context);
  assert.equal(authorized.textContent, '');
  assert.equal(browser.textContent, '');
  assert.equal(form.hidden, true);
  assert.equal(used.hidden, false);
  assert.equal(form.onsubmit, null);
  otherOrder.onclick();
  assert.equal(await exhausted, null);
});

test('home verifies on the lookup page before opening the details document', async () => {
  const source = await readFile(new URL('../ui/single-order-home.html', import.meta.url), 'utf8');
  const shell = await readFile(new URL('../ui/single-order-home-shell.html', import.meta.url), 'utf8');
  assert.match(source, /setOrderProgress\('search'\);[\s\S]*?fetch\('\/api\/public\/orders\/lookup'/);
  assert.match(source, /navigating = await openOrderDetails\(/);
  assert.doesNotMatch(source, /confirmOrderFound|order-transition/);
  assert.match(source, /normalizeOrderNumber/);
  assert.match(source, /\.order-input-wrap:focus-within/);
  assert.match(source, /background: #071a35/);
  assert.match(source, /form\.querySelector\('\.single-action'\)/);
  assert.match(shell, /id="pasteOrderNumber"/);
  assert.match(shell, /id="clearOrderNumber"/);
  assert.doesNotMatch(shell, /النظام يعمل بكفاءة/);
  assert.match(shell, /عرض بيانات الاشتراك ←/);
  assert.match(shell, /<section class="split-top">\s*<div class="account-nav"/);
  assert.match(shell, /class="account-vip"[\s\S]*?حسابي ونقاطي[\s\S]*?قريبًا/);
  assert.doesNotMatch(shell, /<a class="account-vip"|href="https:\/\/my\.advpro\.app"/);
  assert.match(shell, /<rect x="5" y="10" width="14" height="11" rx="2"\/>/);
  assert.doesNotMatch(shell, /style="text-align:end;margin:0 0 12px"/);
  assert.match(source, /\.account-vip\s*\{/);
  assert.match(source, /background: rgba\(5, 10, 24, \.86\)/);
  assert.match(source, /top: calc\(12px \+ env\(safe-area-inset-top, 0px\)\); left: 12px/);
});

test('account credentials require the registered phone last four digits and follow the approved session window', async () => {
  const [trackApi, revealClient, accountPortal, chatgpt, crunchyroll, migration, admin, dashboard] = await Promise.all([
    readFile(new URL('../api/public/track.js', import.meta.url), 'utf8'),
    readFile(new URL('../lib/credential-reveal-client.js', import.meta.url), 'utf8'),
    readFile(new URL('../ui/order-track.html', import.meta.url), 'utf8'),
    readFile(new URL('../ui/chatgpt-portal.html', import.meta.url), 'utf8'),
    readFile(new URL('../ui/crunchyroll-portal.html', import.meta.url), 'utf8'),
    readFile(new URL('../supabase/migrations/20261202000000_phone_last4_command_center.sql', import.meta.url), 'utf8'),
    readFile(new URL('../api/admin/operations.js', import.meta.url), 'utf8'),
    readFile(new URL('../ui/admin-dashboard.html', import.meta.url), 'utf8'),
  ]);
  assert.match(trackApi, /_route === 'reveal-credentials'/);
  assert.match(trackApi, /rpc\/verify_order_phone_last4/);
  assert.match(trackApi, /PHONE_LAST4_LOCKED/);
  assert.match(trackApi, /const accountEmail = null, accountPassword = null/);
  assert.match(revealClient, /const visibleFor = remaining \* 1000/);
  assert.match(revealClient, /setTimeout\(conceal, visibleFor\)/);
  assert.match(revealClient, /data-credential-countdown/);
  for (const portal of [accountPortal, chatgpt, crunchyroll]) {
    assert.match(portal, /data-credential-unlock/);
    assert.match(portal, /inputmode="numeric"/);
    assert.match(portal, /maxlength="4"/);
    assert.match(portal, /آخر 4 أرقام من رقم جوالك المسجل في طلب سلة/);
    assert.match(portal, /mountCredentialReveal/);
  }
  assert.match(migration, /failed_attempts\+1/);
  assert.match(migration, /interval '30 minutes'/);
  assert.match(migration, /قفل تحقق أمني بعد 5 محاولات فاشلة/);
  assert.match(migration, /notify_admin_new_order/);
  assert.match(migration, /notify_admin_new_review/);
  assert.match(admin, /reset_phone_verification_lock/);
  assert.match(dashboard, /تنبيهات أمنية 🔴/);
  assert.match(dashboard, /تحتاج إجراء 🟡/);
  assert.match(dashboard, /طلبات وتقييمات 🟢/);
  assert.match(dashboard, /عرض آخر 4 أرقام \/ إعادة ضبط قفل التحقق/);
});

test('home accepts the first submit while settings and browser modules are still loading', async () => {
  const source = await readFile(new URL('../ui/single-order-home.html', import.meta.url), 'utf8');
  const script = source.match(/<script>([\s\S]*?)<\/script>/)[1];
  const button = { disabled: true };
  const events = new Map();
  const orderInput = {
    value: '',
    addEventListener: (name, handler) => events.set(name, handler),
    setAttribute() {},
    removeAttribute() {},
    focus() {},
  };
  const message = { toggleAttribute() {} };
  const elements = {
    singleOrderLookup: {
      querySelector: () => button,
      addEventListener: (name, handler) => events.set(name, handler),
    },
    singleOrderNumber: orderInput,
    singleLookupMessage: message,
    pasteOrderNumber: { addEventListener() {} },
    clearOrderNumber: { addEventListener() {} },
  };
  let finishLoading;
  const pendingModule = new Promise(resolve => { finishLoading = resolve; });
  const requests = [];
  const localValues = new Map();
  runInNewContext(script.replaceAll('import(', 'loadModule('), {
    document: {
      getElementById: id => elements[id],
      body: { classList: { add() {} } },
    },
    location: { pathname: '/', search: '' },
    window: {
      addEventListener() {},
      apMaintenanceGate: () => new Promise(() => {}),
    },
    localStorage: {
      getItem: key => localValues.get(key) || null,
      setItem: (key, value) => localValues.set(key, value),
    },
    crypto: { randomUUID: () => 'lookup-anchor-1234' },
    URLSearchParams,
    loadModule(path) {
      if (path === '/lib/order-progress.js') return { setOrderProgress() {} };
      assert.equal(path, '/lib/order-number.js');
      return pendingModule;
    },
    async fetch(url, options) {
      requests.push([url, JSON.parse(options.body)]);
      return { ok: false, status: 404, json: async () => ({ message: 'رقم الطلب غير مسجل' }) };
    },
  });

  assert.equal(button.disabled, false);
  orderInput.value = '١٢٣٤٥٦';
  events.get('input')();
  assert.deepEqual(requests, []);
  const submission = events.get('submit')({ preventDefault() {} });
  assert.equal(button.disabled, true);
  finishLoading({ normalizeOrderNumber });
  await submission;
  assert.deepEqual(requests, [['/api/public/orders/lookup', { orderNumber: '123456', referralCode: null, lookupAnchor: 'lookupanchor1234' }]]);
  assert.equal(message.textContent, 'رقم الطلب غير مسجل');
  assert.equal(button.disabled, false);
});

test('tracking page links to the dedicated compensation portal without legacy support UI', async () => {
  const source = await readFile(new URL('../ui/order-track.html', import.meta.url), 'utf8');
  assert.match(source, /showCompensation = directCompensation/);
  assert.match(source, /compensation-link-line/);
  assert.match(source, /\/compensate\//);
  assert.doesNotMatch(source, /طلب دعم \/ تعويض الضمان \(واتساب\)/);
  assert.doesNotMatch(source, /بوابة Crunchyroll غير مهيأة حاليًا/);
  assert.doesNotMatch(source, /order-watermark/);
  assert.doesNotMatch(source, /Array\.from\(\{ length: 15 \}/);
  assert.match(source, /servicePortalBase = actions\.crunchyrollPortalUrl \|\| actions\.chatgptPortalUrl/);
  assert.match(source, /policy-details/);
});

test('home page renders immediately without the orange split boot screen', async () => {
  const build = await readFile(new URL('../scripts/build.mjs', import.meta.url), 'utf8');
  const source = await readFile(new URL('../ui/single-order-home.html', import.meta.url), 'utf8');
  assert.doesNotMatch(build, /split-boot/);
  assert.doesNotMatch(build, /body\{opacity:0!important\}/);
  assert.doesNotMatch(source, /portal\.innerHTML/);
});

test('built homepage contains only the current lookup design and disables document caching', async () => {
  const html = await readFile(new URL('../public/home.html', import.meta.url), 'utf8');
  const config = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url), 'utf8'));
  assert.match(html, /<form id="singleOrderLookup"/);
  assert.doesNotMatch(html, /<section class="hero"><span class="chip">نظام الضمان والمتابعة الذكي/);
  assert.doesNotMatch(html, /id="premiumLookup"/);
  assert.ok(config.headers.some(rule => rule.source === '/:path*' && rule.headers.some(header => header.key === 'Cache-Control' && header.value.includes('no-store'))));
});

test('track routes use a dedicated secure loading document without homepage flashes', async () => {
  const html = await readFile(new URL('../public/track.html', import.meta.url), 'utf8');
  const config = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url), 'utf8'));
  assert.match(await headScriptText(html), /dataset\.orderProgress=location\.hash\.startsWith/);
  assert.match(html, /جارٍ التحقق من الطلب…/);
  assert.doesNotMatch(html, /جارِ تجهيز تفاصيل طلبك/);
  assert.doesNotMatch(html, /<form id="singleOrderLookup"/);
  assert.doesNotMatch(html, /id="premiumLookup"/);
  assert.match(html, /class="track-verification-stage single-home">\s*<section class="split-top">/);
  assert.doesNotMatch(html, /نظام الضمان والمتابعة الذكي/);
  assert.ok(config.rewrites.some(route => route.source.includes('(?!api/') && route.destination.includes('_route=portal-page&portal=home')));
  assert.ok(config.redirects.some(route => route.source === '/compensate/:path*' && route.destination === 'https://warranty.advpro.app/:path*'));
});

test('main lookup keeps order details on advpro and exposes service portals only as an optional action', async () => {
  const [lookup, tracking] = await Promise.all([
    readFile(new URL('../api/public/lookup.js', import.meta.url), 'utf8'),
    readFile(new URL('../ui/order-track.html', import.meta.url), 'utf8'),
  ]);
  assert.match(lookup, /issueLookupTicket\(request, found\.tracking_token\)/);
  assert.match(lookup, /redirectTo:\s*`\/\$\{encodeURIComponent\(lookupTicket\)\}`/);
  assert.match(lookup, /verificationRequired:\s*true/);
  assert.doesNotMatch(lookup, /trackingToken:\s*found\.tracking_token/);
  assert.doesNotMatch(lookup, /portalForOrder|redirectTo:\s*['"`]https:\/\/(?:anime|gpt)\.advpro\.app/);
  assert.match(tracking, /الانتقال لبوابة الخدمة لطلب كود الدخول \/ الموافقة ↗/);
  assert.match(tracking, /directOrderMatch/);
  assert.doesNotMatch(tracking, /location\.(?:assign|replace|href)\s*=?.*https:\/\/(?:anime|gpt)\.advpro\.app/);
});

test('lookup handoff is short lived without relying on a volatile edge IP', async () => {
  const source = await readFile(new URL('../lib/lookup-ticket.js', import.meta.url), 'utf8');
  assert.match(source, /`2\|\$\{trackingToken\}\|\$\{Math\.floor\(Date\.now\(\) \/ 1000\) \+ 300\}`/);
  assert.match(source, /const validLegacyAddress = current \|\| boundAddress === addressTag\(request\)/);
  assert.doesNotMatch(source, /const plaintext = `\$\{trackingToken\}\|\$\{Math\.floor\(Date\.now\(\) \/ 1000\) \+ 120\}\|\$\{addressTag\(request\)\}`/);
});

test('reCAPTCHA uses the corner badge and refreshes after each protected request', async () => {
  const source = await readFile(new URL('../lib/recaptcha-client.js', import.meta.url), 'utf8');
  assert.match(source, /document\.body\.appendChild\(slot\)/);
  assert.match(source, /size: 'invisible', badge: 'bottomright'/);
  assert.match(source, /finally \{ reset\(\); lastScope = null; \}/);
  assert.doesNotMatch(source, /size: 'normal'/);
});

test('reCAPTCHA badge appears at lookup and disappears inside order details', async () => {
  const source = await readFile(new URL('../lib/recaptcha-client.js', import.meta.url), 'utf8');
  let details = false, lookup = false, badge = null, mutation, onPageShow, renders = 0, resets = 0;
  const control = { parentNode: {}, addEventListener() {}, insertAdjacentHTML() {} };
  const form = { id: 'singleOrderLookup', hidden: false, isConnected: true,
    getClientRects: () => [1], closest: () => null, querySelector: () => control, addEventListener() {} };
  const document = {
    readyState: 'complete',
    head: { appendChild() {} }, body: { appendChild(node) { badge = node; } },
    createElement: () => ({ remove() { if (this === badge) badge = null; } }),
    getElementById: id => id === 'advanced-pro-recaptcha' ? badge : null,
    querySelector: selector => selector.includes('recaptcha-site-key') ? { content: 'fixture-key' }
      : selector === '.order-portal.order-details' && details ? {} : null,
    querySelectorAll: () => lookup ? [form] : [],
  };
  const window = { fetch: async () => ({}), addEventListener(name, callback) { if (name === 'pageshow') onPageShow = callback; },
    grecaptcha: { render: () => { renders++; return 0; }, reset: () => { resets++; } } };
  runInNewContext(source, { document, window, location: { href: 'https://advpro.app/' },
    MutationObserver: class { constructor(callback) { mutation = callback; } observe() {} },
    console, Promise, Map });
  details = true;
  mutation();
  await Promise.resolve();
  assert.equal(renders, 0);
  assert.equal(badge, null);
  details = false; lookup = true;
  mutation();
  await Promise.resolve();
  assert.equal(renders, 1);
  assert.equal(badge.id, 'advanced-pro-recaptcha');
  onPageShow({ persisted: true });
  assert.equal(renders, 1);
  assert.equal(resets, 1);
  details = true;
  mutation();
  assert.equal(badge, null);
});

test('reCAPTCHA intercepts entry requests but lets verified detail actions through', async () => {
  const source = await readFile(new URL('../lib/recaptcha-client.js', import.meta.url), 'utf8');
  const calls = [];
  const document = {
    readyState: 'loading', head: { appendChild() {} },
    createElement: () => ({}), addEventListener() {},
    querySelector: selector => selector.includes('recaptcha-site-key') ? { content:'fixture-key' } : null,
    querySelectorAll: () => [],
  };
  const window = { fetch: async (url, options) => { calls.push([url, options.method]); return { ok:true }; } };
  runInNewContext(source, { document, window, location:{ href:'https://anime.advpro.app/', origin:'https://anime.advpro.app' }, URL, Map, Promise });
  await window.fetch('/api/public/crunchyroll/reset-screen', { method:'POST' });
  await window.fetch('/api/public/track/credentials', { method:'POST' });
  await window.fetch('/api/public/compensate/submit', { method:'POST' });
  assert.deepEqual(calls.map(([url]) => url), [
    '/api/public/crunchyroll/reset-screen', '/api/public/track/credentials', '/api/public/compensate/submit',
  ]);
  await assert.rejects(window.fetch('/api/public/crunchyroll/access', { method:'POST' }), /التحقق الأمني/);
  assert.equal(calls.length, 3);
});

test('entry verification survives pageshow and forwards a token from either completion path', async () => {
  const source = await readFile(new URL('../lib/recaptcha-client.js', import.meta.url), 'utf8');
  for (const path of ['callback', 'promise']) {
    let badge, onPageShow, complete, begin, resets = 0;
    const started = new Promise(resolve => { begin = resolve; });
    const control = { parentNode: {}, insertAdjacentHTML() {}, addEventListener() {} };
    const form = { id: 'accessForm', isConnected: true, getClientRects: () => [1], closest: () => null,
      addEventListener() {}, querySelector: () => control };
    const document = {
      readyState: 'complete', head: { appendChild() {} }, body: { appendChild(node) { badge = node; } },
      createElement: () => ({}), getElementById: () => badge, querySelectorAll: () => [form],
      querySelector: selector => selector.includes('recaptcha-site-key') ? { content: 'fixture-key' } : null,
    };
    const window = {
      fetch: async (_url, options) => options.headers.get('x-recaptcha-token'),
      addEventListener(_name, callback) { onPageShow = callback; },
      grecaptcha: {
        render(_slot, options) { if (path === 'callback') complete = options.callback; return 0; },
        execute() {
          begin();
          if (path === 'promise') return new Promise(resolve => { complete = resolve; });
          return Promise.resolve();
        },
        reset() { resets++; },
      },
    };
    runInNewContext(source, { document, window, location: new URL('https://anime.advpro.app/'),
      URL, Headers, AbortSignal, setTimeout, clearTimeout, MutationObserver: class { observe() {} } });
    const lookup = window.fetch('/api/public/crunchyroll/lookup', { method: 'POST' });
    await started;
    onPageShow({ persisted: false });
    onPageShow({ persisted: true });
    assert.equal(resets, 0);
    complete('fixture-token');
    assert.equal(await lookup, 'fixture-token');
    assert.equal(resets, 1);
  }
});

test('device challenge carries the stored anchor for cookie recovery', async () => {
  const source = await readFile(new URL('../lib/order-progress.js', import.meta.url), 'utf8');
  assert.match(source, /const bindAnchor = await getBindAnchor\(token\);\s+const \{ response, data \} = await post\(\{ action: 'challenge', bindAnchor \}\)/);
});

test('all public portals serve a shared loader and order details require explicit terms consent', async () => {
  const progressCss = await readFile(new URL('../ui/order-progress.css', import.meta.url), 'utf8');
  const homeShell = await readFile(new URL('../ui/single-order-home-shell.html', import.meta.url), 'utf8');
  assert.match(progressCss, /html:is\(\[data-order-progress="verify"\],\[data-order-progress="details"\],\[data-order-progress="mismatch"\]\) #advanced-pro-recaptcha \.grecaptcha-badge \{ visibility: hidden; \}/);
  assert.match(homeShell, /class="security-note portal-health"[\s\S]*?جميع الخوادم ورادار الرموز يعملان بكفاءة[\s\S]*?استجابة خلال 10 ثوانٍ/);
  assert.doesNotMatch(homeShell, /حماية ذكية غير مرئية/);
  for (const name of ['home','track','chatgpt','crunchyroll','compensate']) {
    const html = await readFile(new URL(`../public/${name}.html`, import.meta.url), 'utf8');
    assert.equal(html.match(/id="orderProgress"/g)?.length, 1, name);
    assert.equal(html.match(/class="verification-orbit"/g)?.length, 1, name);
    assert.match(html, /جارٍ التحقق من الطلب…/);
    assert.match(html, /verification-done-label">تم العثور على طلبك/);
    assert.match(html, /class="clean-footer"/);
    assert.match(html, /لا تجد رقم الطلب؟/);
    assert.match(html, /© بوابة أدفانسد برو/);
    assert.doesNotMatch(html, /آراء عملائنا المعتمدة|id="socialProof"|id="proofTrack"/);
    assert.doesNotMatch(html, /deviceBindingForm|أوافق على ربط الاشتراك|confirmOrderFound|id="continueToDevice"/);
    assert.equal(html.match(/<body\b/g)?.length, 1, name);
    if (name !== 'home') {
      assert.match(await headScriptText(html), /dataset\.orderProgress=location\.hash\.startsWith/, name);
    }
  }
  const source = await readFile(new URL('../ui/order-track.html', import.meta.url), 'utf8');
  assert.match(source, /id=\"termsConsent\"/);
  assert.match(source, /id=\"confirmTermsConsent\"/);
  assert.match(source, /accepted:true/);
});

test('fulfillment migration resets subscription and warranty start dates', async () => {
  const sql = await readFile(new URL('../supabase/migrations/018_subscription_starts_on_fulfillment.sql', import.meta.url), 'utf8');
  assert.match(sql, /starts_at = v_started_at/);
  assert.match(sql, /expires_at = v_started_at \+ make_interval/);
  assert.match(sql, /warranty_expires_at = case when has_warranty/);
  assert.match(sql, /status = 'delivered'/);
});

test('delivery estimate is configurable and exposed to pending orders', async () => {
  const migration = await readFile(new URL('../supabase/migrations/025_order_delivery_estimate.sql', import.meta.url), 'utf8');
  const admin = await readFile(new URL('../api/admin/operations.js', import.meta.url), 'utf8');
  const dashboard = await readFile(new URL('../ui/admin-dashboard.html', import.meta.url), 'utf8');
  const publicInfo = await readFile(new URL('../lib/public-info-handlers.js', import.meta.url), 'utf8');
  assert.match(migration, /default_delivery_estimate text/);
  assert.match(admin, /save_delivery_estimate/);
  assert.match(dashboard, /الوقت المتوقع للتسليم الافتراضي/);
  assert.match(publicInfo, /defaultDeliveryEstimate/);
});

