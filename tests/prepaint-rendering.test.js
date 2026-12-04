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
  const boot = html.indexOf(`classList.add('${routeClass}')`);
  const body = html.indexOf('<body>');
  const reveal = html.indexOf(revealRule);

  assert.ok(hide >= 0 && hide < body, 'the pre-paint guard must be parsed in <head>');
  if (boot < 0 || boot > body) {
    // The build extracts inline classic scripts into synchronous head assets.
    const scripts=Array.from(html.slice(0,body).matchAll(/<script\b([^>]*)\bsrc="([^"]+)"([^>]*)><\/script>/g));
    let found=false;
    for(const [,before,src,after] of scripts){
      if(/\b(?:async|defer|type\s*=\s*"module")\b/i.test(before+' '+after))continue;
      const source=await readFile(new URL('../public'+src,import.meta.url),'utf8');
      if(source.includes(`classList.add('${routeClass}')`)){found=true;break}
    }
    assert.ok(found,'a synchronous head script must apply the route class before <body> is parsed');
  } else assert.ok(boot < body, 'the route class must be applied before <body> is parsed');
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
    assert.match(html, /html:root \{ color-scheme: only light; background-color: #071a35; \}/);
    assert.match(html, /env\(safe-area-inset-top, 0px\)/);
    assert.doesNotMatch(html, /النظام يعمل بكفاءة|class="eyebrow"/);
  }
});
