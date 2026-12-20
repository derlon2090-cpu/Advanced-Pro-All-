import test from 'node:test';
import { normalizeOrderNumber } from '../lib/order-number.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const source = (await readFile(new URL('../ui/quick-view.js', import.meta.url), 'utf8'))
  .replace("import { normalizeOrderNumber } from './order-number.js';", '');

function renderInfoPage(search) {
  const home = { href: 'https://advpro.app/' };
  const back = { href: 'https://advpro.app/', textContent: '→ العودة إلى بوابة الاستعلام' };
  const next = { href: 'https://advpro.app/support' };
  const footer = { href: 'https://advpro.app/privacy-security' };
  const label = { textContent: 'الشروط والضمان' };
  const heading = { textContent: label.textContent };
  const rules = { href: 'https://advpro.app/terms-warranty', querySelector: () => label };
  const all = [home, back, next, footer, rules];
  const document = {
    readyState: 'complete',
    addEventListener() {},
    querySelector: selector => ({ '.info-main': {}, '.info-back': back, '.info-intro h1': heading })[selector] || null,
    querySelectorAll: selector => selector === 'a[href="/"], a[href="https://advpro.app/"]'
      ? [home, back] : selector.includes('a[href') ? all : [],
  };
  runInNewContext(source, {
    document,
    location: { search, pathname:'/terms-warranty', href: 'https://advpro.app/terms-warranty' + search, origin: 'https://advpro.app' },
    URL, URLSearchParams, Date, Intl, normalizeOrderNumber,
  });
  return { home, back, next, footer, label, heading };
}

test('information pages return to the Crunchyroll portal and keep their source across links', () => {
  const { home, back, next, footer } = renderInfoPage('?from=anime');
  assert.equal(home.href, 'https://anime.advpro.app/');
  assert.equal(back.href, 'https://anime.advpro.app/');
  assert.match(back.textContent, /بوابة كرانشي رول/);
  assert.equal(next.href, 'https://advpro.app/support?from=anime');
  assert.equal(footer.href, 'https://advpro.app/privacy-security?from=anime');
});

test('information pages opened directly still return to the main inquiry portal', () => {
  const { home, back, next } = renderInfoPage('');
  assert.equal(home.href, 'https://advpro.app/');
  assert.equal(back.href, 'https://advpro.app/');
  assert.equal(next.href, 'https://advpro.app/support');
});

test('rules heading and footer label agree for each portal', () => {
  for (const [search, expected] of [['', 'الشروط والضمان'], ['?from=anime', 'قوانين كرانشي رول']]) {
    const { label, heading } = renderInfoPage(search);
    assert.equal(label.textContent, expected);
    assert.equal(heading.textContent, expected);
  }
});

test('full information pages share responsive footer links and icon styles with both portals', async () => {
  const css = await readFile(new URL('../ui/portal-navigation.css', import.meta.url), 'utf8');
  for (const page of ['home', 'crunchyroll', 'status', 'privacy-security', 'terms-warranty', 'support']) {
    const html = await readFile(new URL('../public/' + page + '.html', import.meta.url), 'utf8');
    assert.ok(html.includes(css), page);
    assert.equal((html.match(/<a [^>]*data-quick-view="/g) || []).length, 4, page);
  }
});
