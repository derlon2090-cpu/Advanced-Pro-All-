import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../ui/quick-view.js', import.meta.url), 'utf8');

function renderInfoPage(search) {
  const home = { href: 'https://advpro.app/' };
  const back = { href: 'https://advpro.app/', textContent: '→ العودة إلى بوابة الاستعلام' };
  const next = { href: 'https://advpro.app/support' };
  const footer = { href: 'https://advpro.app/privacy-security' };
  const all = [home, back, next, footer];
  const document = {
    readyState: 'complete',
    addEventListener() {},
    querySelector: selector => selector === '.info-main' ? {} : selector === '.info-back' ? back : null,
    querySelectorAll: selector => selector === 'a[href="/"], a[href="https://advpro.app/"]'
      ? [home, back] : selector.includes('a[href') ? all : [],
  };
  runInNewContext(source, {
    document,
    location: { search, href: 'https://advpro.app/terms-warranty' + search, origin: 'https://advpro.app' },
    URL, URLSearchParams, Date, Intl,
  });
  return { home, back, next, footer };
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
