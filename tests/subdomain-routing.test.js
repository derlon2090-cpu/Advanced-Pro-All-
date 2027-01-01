import test from 'node:test';
import assert from 'node:assert/strict';
import { access, readdir, readFile } from 'node:fs/promises';
import { blockAdminOutsideOfficialHost, isAdminHost, requestHost } from '../lib/host-routing.js';
import { servePortalPage } from '../lib/portal-page.js';
import worker from '../worker/index.js';

test('old hosting links redirect to the current portals without rendering a page', async () => {
  const routes = {
    '/': 'https://advpro.app/',
    '/track/example': 'https://advpro.app/track/example',
    '/crunchyroll/example?order=42': 'https://anime.advpro.app/example?order=42',
    '/chatgpt/example': 'https://gpt.advpro.app/example',
    '/compensate/example': 'https://warranty.advpro.app/example',
    '/loyalty': 'https://my.advpro.app/',
    '/admin': 'https://waleed.advpro.app/',
  };
  for (const [path, destination] of Object.entries(routes)) {
    const response = await worker.fetch(new Request('https://old-portal.example' + path), {});
    assert.equal(response.status, 307);
    assert.equal(response.headers.get('location'), destination);
    assert.equal(await response.text(), '');
  }
});
import { referencedScriptText } from './helpers/built-scripts.js';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const hostOf = route => route.has?.find(condition => condition.type === 'host')?.value;

test('official hosts route to isolated portal documents', async () => {
  const config = JSON.parse(await read('vercel.json'));
  const expected = new Map([
    ['waleed.advpro.app', '/api/admin/session?_route=admin-page'],
    ['my.advpro.app', '/api/public/lookup?_route=portal-page&portal=hub'],
    ['anime.advpro.app', '/api/public/lookup?_route=portal-page&portal=anime'],
    ['gpt.advpro.app', '/api/public/lookup?_route=portal-page&portal=gpt'],
    ['warranty.advpro.app', '/api/public/lookup?_route=portal-page&portal=warranty'],
  ]);
  for (const [host, destination] of expected) {
    assert.ok(config.rewrites.some(route => hostOf(route) === host && route.destination === destination), `${host} must route to ${destination}`);
  }
  assert.ok(config.rewrites.some(route => hostOf(route) === 'advpro.app' && route.destination === '/api/public/lookup?_route=portal-page&portal=home'));
  assert.ok(config.redirects.some(route => hostOf(route) === 'www.advpro.app' && route.statusCode === 301 && route.destination === 'https://advpro.app/:path*'));
});

test('legacy approval rewrites are removed', async () => {
  const config = JSON.parse(await read('vercel.json'));
  for (const route of ['messages','start-reauth','open-approval','window-status','reopen-window']) {
    assert.ok(!config.rewrites.some(rewrite => rewrite.source === `/api/public/crunchyroll/${route}`));
  }
});

test('main portal accepts long device-bound lookup tickets only within the ticket format',async()=>{
  for(const [path,status] of [['lt_'+'a'.repeat(420),200],['lt_'+'a'.repeat(421),404],
    ['x'.repeat(129),404],['lt_'+'a'.repeat(310)+'/other',404]]){
    const response={status(value){this.code=value;return this},setHeader(){return this},send(html){this.html=html}};
    await servePortalPage({url:'/'+path,headers:{host:'advpro.app'}},response,'home');
    assert.equal(response.code,status);
    if(status===200)assert.match(response.html,/order-progress\.js/);
  }
});

test('direct main-domain order URL returns a complete document with root-relative assets and no redirect', async () => {
  const token = '15006bf0e8fea832fbefef3e3401f93aae5e600a2fc328dd';
  const headers = new Map();
  const result = { statusCode: 0, body: '', status(code) { this.statusCode = code; return this; }, setHeader(name, value) { headers.set(name.toLowerCase(), value); return this; }, send(body) { this.body = body; return this; } };
  await servePortalPage({ url: `/${token}`, headers: { host: 'advpro.app' } }, result, 'home');
  assert.equal(result.statusCode, 200);
  assert.match(headers.get('cache-control'), /s-maxage=15/);
  assert.doesNotMatch(headers.get('cache-control'), /no-store/);
  assert.equal(headers.get('location'), undefined);
  assert.match(result.body, /<script type="module" src="\/lib\/order-progress\.js"><\/script>/);
  assert.match(result.body, /href="\/assets\/bawaba-favicon\.png"/);
  assert.ok((await referencedScriptText(result.body)).includes('location.pathname.match(/^\\/([a-zA-Z0-9_-]{16,430})\\/?$/)'));
  for (const [, attribute, target] of result.body.matchAll(/\b(href|src)="([^"]+)"/g)) {
    if (!/\.(?:css|js|png|jpe?g|svg|ico)(?:[?#]|$)/i.test(target)) continue;
    if (/^(?:https?:|#|data:|mailto:|tel:)/.test(target)) continue;
    assert.ok(target.startsWith('/'), `${attribute} must be root-relative: ${target}`);
  }
});

test('loyalty portal is canonical on my.advpro.app and legacy paths redirect permanently', async () => {
  const config = JSON.parse(await read('vercel.json'));
  assert.ok(config.rewrites.some(route => route.source === '/' && hostOf(route) === 'my.advpro.app' && route.destination.includes('portal=hub')));
  assert.ok(!config.rewrites.some(route => route.source === '/my'));
  for (const source of ['/my', '/my/:path*', '/loyalty', '/loyalty/:path*']) {
    assert.ok(config.redirects.some(route => route.source === source && hostOf(route) === 'advpro.app' && route.destination === 'https://my.advpro.app' && route.statusCode === 301), source);
  }
  const [shell, admin, loyalty, badge] = await Promise.all([
    read('ui/single-order-home-shell.html'), read('ui/admin-dashboard.html'), read('lib/customer-loyalty.js'), read('lib/salla-loyalty-badge.js'),
  ]);
  assert.doesNotMatch(shell, /https:\/\/my\.advpro\.app/);
  for (const source of [admin, loyalty, badge]) {
    assert.match(source, /https:\/\/my\.advpro\.app/);
    assert.doesNotMatch(source, /https:\/\/advpro\.app\/my/);
  }
});

test('legacy portal paths redirect permanently to their official subdomains', async () => {
  const config = JSON.parse(await read('vercel.json'));
  const destinations = { crunchyroll: 'anime', chatgpt: 'gpt', compensate: 'warranty' };
  for (const [service, host] of Object.entries(destinations)) {
    assert.ok(config.redirects.some(route => route.source === `/${service}` && route.destination === `https://${host}.advpro.app/` && route.statusCode === 301));
    assert.ok(config.redirects.some(route => route.source === `/${service}/:path*` && route.destination === `https://${host}.advpro.app/:path*` && route.statusCode === 301));
  }
});

test('successful lookups stay on the portal host that the customer opened', async () => {
  const sources = await Promise.all([
    read('api/public/lookup.js'),
    read('api/public/crunchyroll.js'),
    read('api/public/chatgpt.js'),
  ]);
  for (const source of sources) {
    assert.match(source, /redirectTo:\s*`\/\$\{encodeURIComponent\((?:lookupTicket|ticket)\)\}`/);
    assert.doesNotMatch(source, /redirectTo:\s*`https:\/\/(?:anime|gpt|warranty)\.advpro\.app/);
  }
});

test('admin host isolation blocks official non-admin hosts and accepts forwarded host', () => {
  assert.equal(requestHost({ headers: { 'x-forwarded-host': 'waleed.advpro.app:443, proxy.local' } }), 'waleed.advpro.app');
  assert.equal(isAdminHost('waleed.advpro.app'), true);
  for (const host of ['advpro.app', 'www.advpro.app', 'anime.advpro.app', 'gpt.advpro.app', 'warranty.advpro.app', 'unknown.advpro.app']) {
    assert.equal(blockAdminOutsideOfficialHost({ headers: { host } }), true, host);
  }
  assert.equal(blockAdminOutsideOfficialHost({ headers: { host: 'waleed.advpro.app' } }), false);
  assert.equal(blockAdminOutsideOfficialHost({ headers: { host: 'localhost:3000' } }), false);
});

test('public admin path is rewritten to a real 404 response handler', async () => {
  const config = JSON.parse(await read('vercel.json'));
  const blocked = config.rewrites.filter(route => route.source === '/admin' || route.source === '/admin/:path*');
  assert.equal(blocked.length, 2);
  assert.ok(blocked.every(route => route.destination.includes('_route=not-found')));
  const lookup = await read('api/public/lookup.js');
  assert.match(lookup, /_route === 'not-found'/);
  assert.match(lookup, /response\.status\(404\)/);
});

test('the public artifact only includes browser code', async () => {
  for (const file of ['admin-auth.js', 'account-credentials.js', 'inbound-verification.js', 'crunchyroll-network.js']) {
    await assert.rejects(access(new URL('../public/lib/' + file, import.meta.url)), { code:'ENOENT' });
  }
  const publicRoot = new URL('../public/', import.meta.url);
  const moduleDir = new URL('lib/', publicRoot);
  const generated = new URL('assets/', publicRoot);
  for (const moduleUrl of [
    ...(await readdir(moduleDir)).filter(file => file.endsWith('.js')).map(file => new URL(file, moduleDir)),
    ...(await readdir(generated)).filter(file => /^inline-.*\.js$/.test(file)).map(file => new URL(file, generated)),
  ]) {
    const source = await readFile(moduleUrl, 'utf8');
    for (const [, target] of source.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*)["']((?:\.\/|\/lib\/)[\w-]+\.js)(?:\?[^"']*)?["']/g)) {
      const dependency = target.startsWith('/lib/') ? new URL(target.slice(1), publicRoot) : new URL(target, moduleUrl);
      assert.ok(await access(dependency).then(() => true, () => false), moduleUrl.pathname + ' imports missing ' + target);
    }
  }
});

test('build emits host-specific pages and official environment defaults', async () => {
  const [home, admin, crunchyroll, chatgpt, compensate, env, track] = await Promise.all([
    read('public/home.html'), read('dist/admin.html'), read('public/crunchyroll.html'),
    read('public/chatgpt.html'), read('public/compensate.html'), read('.env.example'), read('public/track.html'),
  ]);
  assert.match(home, /singleOrderLookup/);
  assert.match(admin, /لوحة الإدارة/);
  assert.match(crunchyroll, /بوابة كرانشي رول/);
  for (const [page, suffix, title] of [[home, '', 'الشروط والضمان'], [crunchyroll, '?from=anime', 'قوانين كرانشي رول']]) {
    const footer = page.match(/<footer class="clean-footer"[^>]*>([\s\S]*?)<\/footer>/)[1];
    const links = [...footer.matchAll(/<a href="([^"]+)" data-quick-view="([^"]+)">([\s\S]*?)<\/a>/g)];
    assert.deepEqual(links.map(link => link[2]), ['status', 'privacy-security', 'terms-warranty', 'support']);
    for (const [, href, key, content] of links) {
      assert.equal(href, 'https://advpro.app/' + key + suffix);
      assert.match(content, /<svg class="portal-wide"[^>]*aria-hidden="true"/);
      assert.match(content, /width="18" height="18" fill="none" stroke="#ff9954"/);
      if (key === 'terms-warranty') assert.equal(content.split('</svg>').at(-1).trim(), '<span>' + title + '</span>');
    }
  }
  assert.match(chatgpt, /بوابة تفعيل وإدارة اشتراك ChatGPT/);
  assert.match(compensate, /بوابة مراجعة طلبات التعويض/);
  assert.doesNotMatch(home, /id="lookup"|id="admin"|id="signIn"|id="service"/);
  assert.doesNotMatch(track, /id="lookup"|id="admin"|id="service"/);
  assert.doesNotMatch(admin, /id="lookup"|id="portal"|id="service"/);
  for (const line of [
    'APP_BASE_URL=https://advpro.app',
    'ADMIN_BASE_URL=https://waleed.advpro.app',
    'CR_PORTAL_URL=https://anime.advpro.app',
    'GPT_PORTAL_URL=https://gpt.advpro.app',
    'CLAIM_PORTAL_URL=https://warranty.advpro.app',
  ]) assert.ok(env.includes(line), line);
});

test('customer links use canonical referral and compensation hosts', async () => {
  const [trackApi, trackUi, crunchyroll, chatgpt] = await Promise.all([
    read('api/public/track.js'), read('ui/order-track.html'), read('ui/crunchyroll-portal.html'), read('ui/chatgpt-portal.html'),
  ]);
  assert.match(trackApi, /https:\/\/advpro\.app/);
  assert.match(trackUi, /https:\/\/warranty\.advpro\.app\//);
  assert.doesNotMatch(crunchyroll, /https:\/\/warranty\.advpro\.app\//);
  assert.match(chatgpt, /https:\/\/warranty\.advpro\.app\//);
});
