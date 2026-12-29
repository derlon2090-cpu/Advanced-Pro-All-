import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const readBuiltDocument = async names => {
  for (const name of names) {
    try { return await readFile(new URL(`../public/${name}`, import.meta.url), 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  throw new Error(`Missing built document: ${names.join(' or ')}`);
};

const assertNoLegacyPrepaint = async (documentNames, routeClass, revealRule) => {
  const html = await readBuiltDocument(documentNames);
  const hide = html.indexOf('html.current-home body,html.current-track body{visibility:hidden}');
  let boot=-1;
  for(const match of html.matchAll(/<script src="(\/assets\/inline-[a-f0-9]+\.js)"><\/script>/g)){
    const script=await readFile(new URL('../public'+match[1],import.meta.url),'utf8');
    if(script.includes('classList.add("'+routeClass+'")')){boot=match.index;break}
  }
  const body = html.indexOf('<body>');
  const reveal = html.indexOf(revealRule.replace(' { ','{').replace(': ',':').replace(' !','!').replace('; }','}'));

  assert.ok(hide >= 0 && hide < body, 'the pre-paint guard must be parsed in <head>');
  assert.ok(boot >= 0 && boot < body, 'the route class must be applied before <body> is parsed');
  assert.ok(reveal > body, 'the current interface must reveal only after its styles are parsed');
};

test('homepage never paints the legacy interface before the current design', async () => {
  await assertNoLegacyPrepaint(['home.html', 'index.html'], 'current-home', 'html.current-home body { visibility: visible !important; }');
});

test('order tracking never paints the legacy interface before the secure design', async () => {
  await assertNoLegacyPrepaint(['track.html'], 'current-track', 'html.current-track body { visibility: visible !important; }');
});

test('customer documents match the initial browser canvas to the dark portal background', async () => {
  const documents = await Promise.all(['home', 'track', 'chatgpt', 'crunchyroll', 'compensate']
    .map(name => readBuiltDocument([name + '.html'])));
  for (const html of documents) {
    assert.match(html, /<meta name="viewport" content="[^"]*viewport-fit=cover">/);
    assert.equal(Array.from(html.matchAll(/<meta name="color-scheme" content="([^"]+)">/g), match => match[1]).join(), 'only light');
    assert.equal(Array.from(html.matchAll(/<meta name="theme-color" content="([^"]+)">/g), match => match[1]).join(), '#071a35');
    assert.match(html,/html:root\{color-scheme:only light;background-color:#071a35\}/);
    assert.match(html, /env\(safe-area-inset-top,\s*0px\)/);
    assert.doesNotMatch(html, /النظام يعمل بكفاءة|class="eyebrow"/);
  }
});
