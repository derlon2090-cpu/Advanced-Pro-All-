import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { normalizeOrderNumber } from '../lib/order-number.js';
import { isOrderLinkToken } from '../lib/lookup-format.js';
import { issueLookupTicket, resolveLookupTicket } from '../lib/lookup-ticket.js';
import { createDeviceBinding } from '../lib/device-binding.js';
import { headScriptText } from './helpers/built-scripts.js';

test('order tracking uses the split brand layout and explicit lifecycle labels', async () => {
  const source = await readFile(new URL('../ui/order-track.html', import.meta.url), 'utf8');
  const {orderState} = await import('../lib/order-state.js');
  assert.equal(orderState({status:'delivered'}).label,'تم التنفيذ');
  assert.equal(orderState({status:'under_review'}).label,'تحت المراجعة');
  assert.equal(orderState({status:'expired'}).label,'منتهي');
  assert.match(source,/من دقيقة إلى 18 ساعة كحد أقصى/);
  assert.match(source,/await loadOrder\(displayedToken\)/);
  assert.match(source,/if \(token !== displayedToken\) return/);
  assert.match(source, /بداية السريان/);
  assert.match(source, /الجهاز الموثّق/);
  assert.match(source, /order-info-grid/);
  assert.match(source,/grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
  assert.match(source, /referral-title-row/);
  assert.doesNotMatch(source, /أصدقاء مكتملين/);
});

test('order details use the unified active-state rules and premium card hierarchy', async () => {
  const source = await readFile(new URL('../ui/order-track.html', import.meta.url), 'utf8');
  assert.match(source, /order\.starts_at \|\| order\.activated_at/);
  assert.equal((await import('../lib/order-state.js')).orderState({days_remaining:3}).active,true);
  assert.match(source, /const deliveryCard = !state\.active && !state\.expired/);
  assert.match(source, /const policyCard = points\.length \?/);
  assert.match(source,/regularCards = packageCard \+ statusCard \+ \(trustedDeviceCard \|\| summaryDeviceCard\)/);
  assert.match(source,/verified \? reminderCard : summaryReminderCard/);
  assert.match(source,/const referralCard = '<section class="engagement" id="verifiedInvite">/);
  assert.doesNotMatch(source,/cardNumber\(/);
  assert.match(source,/const crunchyOrder = identified === 'crunchyroll'/);
  assert.match(source,/const crunchyPortalLink = crunchyOrder && state\.active/);
  assert.match(source,/if \(summary\.order\?\.can_bind_device\) await showOrder\(\)/);
  assert.doesNotMatch(source,/id="summaryVerifyForm"/);
  assert.match(source,/verified \? rating \+ .*orderSessionLog.* : summaryRatingCard \+ summarySessionCard\) \+\s*referralCard;/);
  assert.doesNotMatch(source,/VISA|Mastercard/);
  assert.match(source, /<iso-bar><\/iso-bar>/);
  assert.doesNotMatch(source, /class="support-action"/);
  assert.doesNotMatch(source, /class="dashboard-footer"|id="quickActionDock"/);
  assert.match(source, /progress-ring/);
  assert.match(await readFile(new URL('../lib/order-cards.js', import.meta.url),'utf8'), /reviewExtra.*hidden/);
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
  assert.match(source, /const verifiedToken = await verifyOrderDevice\([\s\S]*?\);\s+if \(!verifiedToken\) return;\s+token = verifiedToken;[\s\S]*?await loadVerifiedOrder\(true\)/);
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

test('general lookup opens the summary locally without a device challenge or automatic portal handoff', async () => {
  const source = await readFile(new URL('../lib/order-progress.js', import.meta.url), 'utf8');
  const token = 'lt_' + 't'.repeat(100);
  const routes = [];
  const open = runInNewContext(
    source.replace(/^import .*;$/gm, '').replaceAll('export ', '') + '\nopenOrderDetails;',
    { URL, isOrderLinkToken, officialHosts:{}, navigator:{userAgent:'Chrome'}, isInAppBrowser:()=>false,
      window:{addEventListener() {}}, document:{documentElement:{dataset:{}}},
      location:{origin:'https://advpro.app',assign:path => routes.push(path)} },
  );
  assert.equal(await open({token,destination:'/'+token,generalDetails:true,previewOnly:true}),true);
  assert.deepEqual(routes,['/'+token+'?view=summary']);
});

test('service lookup keeps the current document until the verified details render', async t => {
  const source = await readFile(new URL('../lib/order-progress.js', import.meta.url), 'utf8');
  const previous=process.env.DEVICE_BINDING_SECRET;
  process.env.DEVICE_BINDING_SECRET='test-browser-binding';
  t.after(()=>previous===undefined?delete process.env.DEVICE_BINDING_SECRET:process.env.DEVICE_BINDING_SECRET=previous);
  const id='00000000-0000-4000-8000-000000000001';
  const binding=createDeviceBinding({headers:{}},id);
  const request={headers:{cookie:'advpro_device_id='+binding.cookie}};
  const token = issueLookupTicket(request,'a'.repeat(48),id);
  assert.ok(token.length>256);
  assert.equal(resolveLookupTicket(request,token),'a'.repeat(48));
  assert.equal(resolveLookupTicket({headers:{}},token),null);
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
      isOrderLinkToken, history: { pushState: (_state, _title, url) => routes.push(url.href) },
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
  await assert.rejects(open({token,destination:'https://untrusted.invalid/'+token}),/تجهيز رابط الطلب/);
  await assert.rejects(open({token,destination:'/'+token+'a'}),/تجهيز رابط الطلب/);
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
  let responseFor = () => ({ ok: true, status: 200, headers: { get: () => 'fresh-anchor' }, json: async () => ({ order: { device_verified: true } }) });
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
  assert.equal((await resume('canonical-token-123456', endpoint, {requireProof:true})).order.device_verified, true);
  assert.deepEqual(saved, [['canonical-token-123456', 'fresh-anchor']]);
  assert.equal(requests.length,1);
  assert.equal(requests[0]['x-order-details-proof'],proof);
  assert.equal(requests[0]['x-device-bind-anchor'],undefined);
  saved.length=0;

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
  assert.equal(authorized.textContent, 'جهاز موثّق');
  assert.equal(browser.textContent, '');
  assert.equal(form.hidden, true);
  assert.equal(used.hidden, false);
  assert.equal(form.onsubmit, null);
  otherOrder.onclick();
  assert.equal(await exhausted, null);
});

test('main lookup verifies pending orders before opening prepared details', async () => {
  const [home,details,progress] = await Promise.all([
    readFile(new URL('../ui/single-order-home.html', import.meta.url),'utf8'),
    readFile(new URL('../ui/order-track.html', import.meta.url),'utf8'),
    readFile(new URL('../lib/order-progress.js', import.meta.url),'utf8'),
  ]);
  assert.match(home,/previewOnly: data\.generalDetails !== true && .*awaiting_restock/);
  assert.match(progress,/if \(generalDetails && onVerified\) \{[\s\S]*?verifyOrderDevice\([\s\S]*?prepareOrderDetails/);
  assert.match(progress,/if \(previewOnly\) \{[\s\S]*?url\.searchParams\.set\('preview', '1'\);[\s\S]*?location\.assign\(url\)/);
  assert.match(details,/get\('preview'\) === '1'[\s\S]*?await loadVerifiedOrder\(\)/);
  assert.doesNotMatch(details,/order\.acknowledged_at/);
});

test('home verifies on the lookup page before opening the details document', async () => {
  const source = await readFile(new URL('../ui/single-order-home.html', import.meta.url), 'utf8');
  const shell = await readFile(new URL('../ui/single-order-home-shell.html', import.meta.url), 'utf8');
  assert.match(source, /setSubmitting\(true\);[\s\S]*?fetch\('\/api\/public\/lookup'/);
  assert.match(source, /navigating = await openOrderDetails\(/);
  assert.doesNotMatch(source, /confirmOrderFound|order-transition/);
  assert.match(source, /normalizeOrderNumber/);
  assert.match(source, /\.order-input-wrap:focus-within/);
  assert.match(source, /background: #070a13/);
  assert.match(source, /form\.querySelector\('\.single-action'\)/);
  assert.match(shell, /id="pasteOrderNumber"/);
  assert.match(shell, /id="clearOrderNumber"/);
  assert.doesNotMatch(shell, /النظام يعمل بكفاءة/);
  assert.match(shell, /متابعة الطلب ←/);
  assert.match(shell, /<header class="portal-nav"[\s\S]*?<section class="split-top">/);
  assert.match(shell, /class="account-vip"[\s\S]*?حسابي ونقاطي[\s\S]*?قريبًا/);
  assert.doesNotMatch(shell, /<a class="account-vip"|href="https:\/\/my\.advpro\.app"/);
  assert.match(shell, /id="lookupTracker"/);
  assert.doesNotMatch(shell, /style="text-align:end;margin:0 0 12px"/);
  assert.match(source, /\.account-vip\s*\{/);
  assert.match(source, /position: sticky; top: 0/);
  assert.match(source, /\.single-card\[data-state="loading"\]/);
});

test('lookup progress starts empty and completes device verification before navigation', async () => {
  const [home, progress] = await Promise.all([
    readFile(new URL('../ui/single-order-home.html', import.meta.url), 'utf8'),
    readFile(new URL('../lib/order-progress.js', import.meta.url), 'utf8'),
  ]);
  assert.match(home, /\.lookup-progress i \{[^}]*width: 0;/);
  assert.match(home, /\.lookup-progress \{[^}]*direction: rtl;/);
  assert.match(home, /\.lookup-tracker li\.active span \{ animation: lookup-spin/);
  assert.match(home, /device: \['done','active','waiting'\]/);
  assert.match(home, /gate: \['done','done','active'\]/);
  assert.match(home, /onDeviceVerified: \(\) => setLookupStage\('gate'\)/);
  assert.match(progress, /onDeviceVerified\?\.\(\);[\s\S]*?if \(onVerified\) \{[\s\S]*?await onVerified\(\)/);
});

test('main lookup waits for verified details and session history before opening the order', async () => {
  const source = await readFile(new URL('../lib/order-progress.js', import.meta.url), 'utf8');
  const ticket = 'lt_' + 't'.repeat(418);
  const canonical = 'canonical-order-token-123456';
  const routes = [], stages = [], requests = [], saved = new Map();
  let anchor = '', releaseHistory, historyRequested;
  const historyStarted = new Promise(resolve => { historyRequested = resolve; });
  const historyResponse = new Promise(resolve => { releaseHistory = resolve; });
  const { openOrderDetails: open, consumePreparedOrder: consume } = runInNewContext(
    source.replace(/^import .*;$/gm, '').replaceAll('export ', '') + '\n({ openOrderDetails, consumePreparedOrder });',
    {
      document: { documentElement: { dataset: {} }, getElementById: () => null },
      navigator: { userAgent: 'Chrome' }, window: { addEventListener() {} },
      location: { origin: 'https://advpro.app', hostname: 'advpro.app', host: 'advpro.app', assign: value => routes.push(value) },
      URL, isOrderLinkToken, AbortSignal, setTimeout, clearTimeout, officialHosts: { app: 'advpro.app' }, isInAppBrowser: () => false,
      collectDeviceDna: async () => ({ deviceName: 'Customer device' }),
      getBindAnchor: async () => anchor,
      saveBindAnchor: async (_token, value) => { anchor = value; },
      sessionStorage: { setItem: (key, value) => saved.set(key, value), getItem: key => saved.get(key), removeItem: key => saved.delete(key) },
      fetch: async (url, options = {}) => {
        requests.push([url, options.headers]);
        if (url === '/api/public/verify-device') {
          const action = JSON.parse(options.body).action;
          const data = action === 'challenge' ? { challenge: 'challenge' } :
            { allowed: true, trackingToken: canonical, bindAnchor: 'device-anchor', proof: '1234567890.' + 'a'.repeat(64) };
          return { ok: true, status: 200, headers: { get: () => null }, json: async () => data };
        }
        if (url.startsWith('/api/public/track?')) return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ order: { device_verified: true, order_number: '123' } }) };
        if (url.includes('/session-logs')) { historyRequested(); return historyResponse; }
        throw new Error('Unexpected request: ' + url);
      },
    },
  );
  const opening = open({ token: ticket, destination: '/' + ticket, generalDetails: true,
    onDeviceVerified: () => stages.push('device'), onVerified: () => stages.push('ready') });
  await historyStarted;
  assert.deepEqual(routes, []);
  assert.deepEqual(stages, ['device']);
  assert.equal(requests.find(([url]) => url.startsWith('/api/public/track?'))[1]['x-device-bind-anchor'], 'device-anchor');
  releaseHistory({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ events: [] }) });
  assert.equal(await opening, true);
  assert.deepEqual(stages, ['device', 'ready']);
  assert.deepEqual(routes, ['/' + canonical]);
  assert.equal(JSON.parse(saved.get('ap_prepared_order:' + canonical)).payload.order.device_verified, true);
  assert.equal(consume(canonical).sessionEvents.length, 0);
  assert.equal(consume(canonical), null);
});

test('Crunchyroll direct orders use the inquiry loader before the lookup form renders', async () => {
  const [track,anime]=await Promise.all(['track','crunchyroll'].map(name=>
    readFile(new URL(`../public/${name}.html`,import.meta.url),'utf8')));
  const loader=html=>html.match(/<div id="portalLoading"[\s\S]*?<\/div>/)?.[0];
  assert.ok(loader(track));
  assert.equal(loader(anime),loader(track));
  assert.equal(anime.match(/id="portalLoading"/g)?.length,1);
  const loadingStyle = anime.indexOf('#portalLoading{min-height:100dvh');
  assert.ok(loadingStyle >= 0 && loadingStyle < anime.indexOf('id="portalLoading"'));
  assert.match(anime, /<\/span><i class="brand-divider" aria-hidden="true"><\/i><img class="crunchy-mark"/);
  assert.doesNotMatch(track, /class="brand-divider"/);
  assert.ok(anime.indexOf('id="portalLoading"') < anime.indexOf('id="entry"'));
  assert.match(anime,/prefers-reduced-motion:reduce\)\{#portalLoading img\{animation:none/);
});

test('order document shows a small logo before prepared details render', async () => {
  const html = await readFile(new URL('../public/track.html', import.meta.url), 'utf8');
  const source = await readFile(new URL('../ui/order-track.html', import.meta.url), 'utf8');
  assert.match(html, /id="portalLoading"[^>]*role="status"/);
  assert.match(html, /id="portalLoading"[^>]*><img[^>]*width="48" height="48"/);
  assert.ok(html.indexOf('#portalLoading{min-height:100dvh') < html.indexOf('id="portalLoading"'));
  assert.match(html, /#portalLoading img\{display:block;width:48px;height:48px;object-fit:contain/);
  assert.match(html, /#portal:has\(>\s*\*\)\s*\+\s*#portalLoading\{display:none\}/);
  assert.match(source, /const prepared = consumePreparedOrder\(token\);[\s\S]*?await loadVerifiedOrder\(false, prepared\.payload\)/);
  assert.doesNotMatch(html, /verification-orbit|جارٍ التحقق من الطلب…/);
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
  assert.match(trackApi, /_route === 'vault-reveal'/);
  assert.match(revealClient, /\/api\/public\/track\?_route=vault-reveal/);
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
  const summary = [];
  const message = { toggleAttribute() {}, append(node) { summary.push(node); } };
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
      createElement: tag => ({tag,style:{}}),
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
    AbortController,
    setTimeout,
    clearTimeout,
    URLSearchParams,
    loadModule(path) {
      if (path === '/lib/order-progress.js') return { setOrderProgress() {} };
      assert.equal(path, '/lib/order-number.js');
      return pendingModule;
    },
    async fetch(url, options) {
      requests.push([url, JSON.parse(options.body)]);
      if (requests.length > 1) return {ok:true,status:200,json:async()=>({
        code:[null,null,'no_portal_product','wrong_portal',undefined][requests.length],
        targetPortalUrl:'https://anime.advpro.app',order:{order_number:'123456',product_name:'<Example>',status:'received',salla_status:'completed'}
      })};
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
  assert.deepEqual(requests, [['/api/public/lookup', { orderNumber: '123456', referralCode: null, lookupAnchor: 'lookupanchor1234' }]]);
  assert.match(message.textContent, /لم نجد طلبًا بهذا الرقم/);
  assert.equal(button.disabled, false);
  for (const expectedLinks of [0,1,0]) {
    summary.length=0;
    await events.get('submit')({preventDefault() {}});
    assert.equal(summary[1]?.textContent,'<Example>');
    assert.match(summary[2]?.textContent,/مكتمل/);
    assert.equal(summary.filter(node=>node.tag==='a').length,expectedLinks);
  }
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
  assert.match(source, /serviceDestination\(order, actions, token\)/);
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

test('track routes render order details without the old verification card', async () => {
  const html = await readFile(new URL('../public/track.html', import.meta.url), 'utf8');
  const config = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url), 'utf8'));
  assert.match(await headScriptText(html), /dataset\.orderProgress=location\.hash\.startsWith/);
  assert.doesNotMatch(html, /جارٍ التحقق من الطلب…|verification-orbit/);
  assert.doesNotMatch(html, /جارِ تجهيز تفاصيل طلبك/);
  assert.doesNotMatch(html, /<form id="singleOrderLookup"/);
  assert.doesNotMatch(html, /id="premiumLookup"/);
  assert.match(html, /class="track-verification-stage single-home">\s*<header class="portal-nav"[\s\S]*?<section class="split-top">/);
  assert.doesNotMatch(html, /نظام الضمان والمتابعة الذكي/);
  assert.ok(config.rewrites.some(route => route.source.includes('(?!api/') && route.destination.includes('_route=portal-page&portal=home')));
  assert.ok(config.redirects.some(route => route.source === '/compensate/:path*' && route.destination === 'https://warranty.advpro.app/:path*'));
});

test('main lookup keeps order details on advpro and exposes service portals only as an optional action', async () => {
  const [lookup, tracking] = await Promise.all([
    readFile(new URL('../api/public/lookup.js', import.meta.url), 'utf8'),
    readFile(new URL('../ui/order-track.html', import.meta.url), 'utf8'),
  ]);
  assert.match(lookup, /issueLookupTicket\(request, found\.tracking_token,found\.id\)/);
  assert.match(lookup, /redirectTo:\s*`\/\$\{encodeURIComponent\(lookupTicket\)\}`/);
  assert.match(lookup, /verificationRequired:\s*true/);
  assert.doesNotMatch(lookup, /trackingToken:\s*found\.tracking_token/);
  assert.doesNotMatch(lookup, /portalForOrder|redirectTo:\s*['"`]https:\/\/(?:anime|gpt)\.advpro\.app/);
  assert.match(tracking, /الانتقال لبوابة الخدمة لاستلام الحساب ←/);
  assert.match(tracking, /directOrderMatch/);
  assert.doesNotMatch(tracking, /location\.(?:assign|replace|href)\s*=?.*https:\/\/(?:anime|gpt)\.advpro\.app/);
});

test('lookup handoff is short lived without relying on a volatile edge IP', async () => {
  const source = await readFile(new URL('../lib/lookup-ticket.js', import.meta.url), 'utf8');
  assert.match(source,/exp=Math.floor\(Date.now\(\)\/1000\)\+300/);
  assert.match(source,/safeEqualSecret\(mac,auth/);
  assert.doesNotMatch(source,/x-forwarded-for/);
  assert.doesNotMatch(source, /const plaintext = `\$\{trackingToken\}\|\$\{Math\.floor\(Date\.now\(\) \/ 1000\) \+ 120\}\|\$\{addressTag\(request\)\}`/);
});

test('silent lookup protection keeps the honeypot without a challenge', async () => {
  const source = await readFile(new URL('../lib/honeypot-client.js', import.meta.url), 'utf8');
  assert.match(source, /aria-hidden="true"/);
  assert.match(source, /tabindex="-1"/);
  assert.match(source, /autocomplete="off"/);
  assert.doesNotMatch(source, /grecaptcha|google\.com|execute\(/);
});
test('device challenge carries the stored anchor for cookie recovery', async () => {
  const source = await readFile(new URL('../lib/order-progress.js', import.meta.url), 'utf8');
  assert.match(source, /const bindAnchor = await getBindAnchor\(token\);\s+const \{ response, data \} = await post\(\{ action: 'challenge', bindAnchor \}\)/);
});

test('all public portals retain device recovery while removing the old loader', async () => {
  const progressCss = await readFile(new URL('../ui/order-progress.css', import.meta.url), 'utf8');
  const homeShell = await readFile(new URL('../ui/single-order-home-shell.html', import.meta.url), 'utf8');
  assert.match(progressCss, /data-order-progress="details"\] \.clean-footer \{ display: none; \}/);
  assert.match(homeShell, /class="security-note portal-health"[\s\S]*?جارٍ فحص حالة الخدمة/);
  assert.doesNotMatch(homeShell, /حماية ذكية غير مرئية/);
  for (const name of ['home','track','chatgpt','crunchyroll','compensate']) {
    const html = await readFile(new URL(`../public/${name}.html`, import.meta.url), 'utf8');
    assert.equal(html.match(/id="orderProgress"/g)?.length, 1, name);
    assert.doesNotMatch(html, /class="verification-orbit"|جارٍ التحقق من الطلب…|verification-done-label/);
    assert.match(html, /class="clean-footer(?:\s|\")/);
    assert.match(html, /الدعم الفني/);
    assert.match(html, /© 2026 بوابة أدفانسد برو/);
    assert.doesNotMatch(html, /آراء عملائنا المعتمدة|id="socialProof"|id="proofTrack"/);
    assert.doesNotMatch(html, /deviceBindingForm|أوافق على ربط الاشتراك|confirmOrderFound|id="continueToDevice"/);
    assert.equal(html.match(/<body\b/g)?.length, 1, name);
    if (name !== 'home') {
      assert.match(await headScriptText(html), /dataset\.orderProgress=location\.hash\.startsWith/, name);
    }
  }
  const source = await readFile(new URL('../ui/order-track.html', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /termsConsent|confirmTermsConsent|accepted:true/);
  assert.match(source, /data-vault-consent/);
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

