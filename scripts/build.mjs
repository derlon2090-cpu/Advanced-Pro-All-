import { withLogoutDeclaration } from '../ui/logout-declaration.mjs';
import { validateMigrations } from './migration-guard.mjs';
import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { infoPages } from '../ui/info-pages.mjs';
import { transform } from 'esbuild';
import { publicPointsConfig } from '../lib/storefront-config.js';

await validateMigrations();

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = resolve(root, "dist");
const publicDir = resolve(root, "public");
const removeGenerated = path => rm(path, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
await removeGenerated(dist);
await removeGenerated(publicDir);
await mkdir(resolve(dist, "server"), { recursive: true });
await mkdir(resolve(dist, "server/lib"), { recursive: true });
await mkdir(resolve(dist, "lib"), { recursive: true });
await mkdir(resolve(dist, ".openai"), { recursive: true });
const workerSource = await readFile(resolve(root, "worker/index.js"), "utf8");
// Sites bundles the Worker entrypoint as an isolated module tree, so runtime
// imports must live beneath dist/server rather than beside that directory.
await writeFile(resolve(dist, "server/index.js"), workerSource.replace("../lib/order-number.js", "./lib/order-number.js"), "utf8");
await cp(resolve(root, "lib/order-number.js"), resolve(dist, "server/lib/order-number.js"));
await cp(resolve(root, "lib/order-number.js"), resolve(dist, "lib/order-number.js"));
await cp(resolve(root, ".openai/hosting.json"), resolve(dist, ".openai/hosting.json"));

const page = (title, body) => `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>
:root{font-family:Tahoma,Arial,sans-serif;color:#fff}*{box-sizing:border-box}body{margin:0;min-height:100vh}a{color:inherit;text-decoration:none}button,input{font:inherit}button{cursor:pointer}
</style></head><body>${body}</body></html>`;
const singleOrderHome = await readFile(resolve(root, "ui/single-order-home.html"), "utf8");
const lookupStyle = singleOrderHome.match(/<style>[\s\S]*?<\/style>/)?.[0];
if (!lookupStyle) throw new Error("Missing lookup styles");
const lookupBehavior = singleOrderHome.replace(lookupStyle, '');
const singleOrderHomeShell = await readFile(resolve(root, "ui/single-order-home-shell.html"), "utf8");
const orderTrack = await readFile(resolve(root, "ui/order-track.html"), "utf8");
const orderTrackShell = await readFile(resolve(root, "ui/order-track-shell.html"), "utf8");
const orderLoading = orderTrackShell.match(/<div id="portalLoading"[\s\S]*?<\/div>/)?.[0];
if (!orderLoading) throw new Error('Missing order loading screen');
const lookupHero = singleOrderHomeShell.match(/<section class="split-top">[\s\S]*?<\/section>/)?.[0];
if (!lookupHero) throw new Error("Missing lookup hero");
const lookupNav = singleOrderHomeShell.match(/<header class="portal-nav"[\s\S]*?<\/header>/)?.[0];
if (!lookupNav) throw new Error("Missing lookup navigation");
const orderProgress = await readFile(resolve(root, "ui/order-progress.html"), "utf8");
const lookupFooter = await readFile(resolve(root, "ui/lookup-footer.html"), "utf8");
const navigationStyle = `<style>${await readFile(resolve(root, "ui/portal-navigation.css"), "utf8")}</style>`;
const orderProgressStyle = `<style>${await readFile(resolve(root, "ui/order-progress.css"), "utf8")}</style>`;
const trackLoadingStyle = '<style>#portalLoading{min-height:100dvh;display:grid;align-content:center;justify-items:center;gap:14px;background:#080f1d;color:#f8fafc;font-weight:700}#portalLoading img{display:block;width:48px;height:48px;object-fit:contain;animation:portalLoadingPulse 1.5s ease-in-out infinite}#portal:has(> *) + #portalLoading{display:none}@keyframes portalLoadingPulse{50%{opacity:.55;transform:scale(.95)}}@media(prefers-reduced-motion:reduce){#portalLoading img{animation:none}}</style>';
// Both entry pages share the same navigation and footer. Keep information page returns on the anime host.
const animeLinks = html => html
  .replace(/href="(?:https:\/\/advpro\.app)?\/(status|privacy-security|terms-warranty|support)"/g,
    'href="https://advpro.app/$1?from=anime"')
  .replaceAll('الشروط والضمان', 'قوانين كرانشي رول');
const animeNav = animeLinks(lookupNav)
  .replace('</span></a>', '</span><i class="brand-divider" aria-hidden="true"></i><img class="crunchy-mark" src="/assets/luffy-avatar.webp" width="36" height="36" alt="لوفي"></a>');
const crunchyrollPortal = (await readFile(resolve(root, "ui/crunchyroll-portal.html"), "utf8"))
  .replace('</head>', () => lookupStyle + trackLoadingStyle + '</head>')
  .replace('<!--order-loading-->', () => orderLoading)
  .replace('<!--lookup-nav-->', () => animeNav)
  .replace('<!--lookup-footer-->', () => animeLinks(lookupFooter));
const chatgptPortal = await readFile(resolve(root, "ui/chatgpt-portal.html"), "utf8");
const compensatePortal = await readFile(resolve(root, "ui/compensate-portal.html"), "utf8");
const localKeySource = (await Promise.all(['local-key','key-eye'].map(name=>readFile(resolve(root,'ui/'+name+'.js'),'utf8')))).join('\n');
const liveClient = (await readFile(resolve(root,'lib/admin-live-client.js'),'utf8')).replace('export function watchAdminChanges','function watchAdminChanges');
const adminDashboard = (await readFile(resolve(root, "ui/admin-dashboard.html"), "utf8")).replace('/*inline-local-key*/',()=>localKeySource).replace('/*inline-admin-live*/',()=>liveClient);
const adminShell = await readFile(resolve(root, "ui/admin-shell.html"), "utf8");
const quickOpsStyle = `<style>${await readFile(resolve(root, 'ui/quick-ops.css'), 'utf8')}</style>`;
const maintenanceMode = await readFile(resolve(root, "ui/maintenance-mode.html"), "utf8");
const palette = "<style>:root{--bg:#071A35!important;--panel:#0A1428!important;--line:#1B3158!important;--blue:#C2410C!important;--cyan:#9A3412!important;--accent:#C2410C!important}body{background:radial-gradient(circle at 85% 0,#9A341233,transparent 32rem),#071A35!important}.top .logo{display:flex!important;align-items:center!important;gap:11px!important;min-width:0}.top .logo>span{display:block;min-width:0;line-height:1.2}.top .logo strong{display:inline-block;color:#F8FAFC}.top .logo b{color:#FB923C}.top .logo .logo-art{width:42px!important;height:42px!important;aspect-ratio:1/1!important;object-fit:cover!important;object-position:50% 37%!important;flex:0 0 42px!important;border-radius:11px!important;display:block!important}.tag.gpt,.status{color:#FDBA74!important;background:#9A341233!important;border-color:#C2410C66!important}.chip{color:#FDBA74!important;background:#9A34121f!important;border-color:#C2410C55!important}.bar i{background:#C2410C!important}</style>";
const currentHomeBoot = "<script>if(location.pathname==='/')document.documentElement.classList.add('current-home')</script>";
const currentTrackBoot = "<script>if(location.pathname.startsWith('/track/')||location.pathname.startsWith('/compensate/')||/^\\/[a-zA-Z0-9_-]{16,430}\\/?$/.test(location.pathname))document.documentElement.classList.add('current-track')</script>";
const progressBoot = "document.documentElement.dataset.orderProgress=location.hash.startsWith('#open=')?'details':'search'";
const trackSearchBoot = `<script>if(/^\\/(?:track|compensate)\\/[^/]+/.test(location.pathname)||/^\\/[a-zA-Z0-9_-]{16,430}\\/?$/.test(location.pathname))${progressBoot}</script>`;
// Match the browser canvas to the page background. Using the orange hero color
// here caused a bright flash while the portal CSS was still being parsed.
const portalThemeColor = "#071a35";
const localFont = `<link rel="preload" href="/assets/fonts/Cairo-Arabic.woff2" as="font" type="font/woff2" crossorigin><style>
@font-face{font-family:Cairo;src:url('/assets/fonts/Cairo-Arabic.woff2') format('woff2');font-style:normal;font-weight:400 900;font-display:swap;unicode-range:U+0600-06FF,U+0750-077F,U+08A0-08FF,U+FB50-FDFF,U+FE70-FEFF}
@font-face{font-family:Cairo;src:url('/assets/fonts/Cairo-Latin.woff2') format('woff2');font-style:normal;font-weight:400 900;font-display:swap;unicode-range:U+0000-024F,U+2000-206F}
html,body,button,input,select,textarea{font-family:Cairo,Tahoma,Arial,sans-serif}
</style>`;
const withLocalFont = html => html.includes('Cairo-Arabic.woff2') ? html : html.replace('</head>', localFont + '</head>');
const withHoneypot = html => html.includes('src="/lib/honeypot-client.js') ? html : html.replace('</head>', '<script type="module" src="/lib/honeypot-client.js?v=4"></script></head>');
const withOrderProgress = (html, boot = "") => withHoneypot(withLocalFont(html))
  .replace(/<meta name="theme-color"[^>]*>/g,'')
  .replace(/<meta name="viewport" content="[^"]*">/, `<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="color-scheme" content="only light"><meta name="theme-color" content="${portalThemeColor}">`)
  .replace("</head>", `<style>html:root { color-scheme: only light; background-color: ${portalThemeColor}; }</style></head>`)
  .replace("</head>", () => orderProgressStyle + navigationStyle + boot + '<script type="module" src="/lib/order-progress.js"></script><script type="module" src="/lib/quick-view.js"></script></head>')
  .replace("<!--order-progress-->", () => orderProgress)
  .replace("<!--lookup-footer-->", () => lookupFooter);
const serviceSearchBoot = (host, prefix) => `<script>if(new RegExp('^'+(location.hostname==='${host}'?'':'/${prefix}')+'/[a-zA-Z0-9_-]{16,128}/?$').test(location.pathname)){
  ${progressBoot};
  ${prefix==='crunchyroll' ? "document.documentElement.classList.add('opening-order')" : ''}
}</script>`;
const browserIcon = '<link rel="icon" type="image/png" sizes="any" href="/assets/bawaba-favicon.png"><link rel="apple-touch-icon" href="/assets/icon-192.png"><link rel="manifest" href="/assets/manifest.json"><meta name="theme-color" content="#070b14"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">';
await mkdir(publicDir, { recursive: true });
// Keep a minimal copy of the public policy in the loader for network failures.
const {enabled, pointsPerItem, includeSaleProducts, excludedProductIds} = publicPointsConfig(process.env);
const widget = await transform(await readFile(resolve(root, 'ui/salla-points-widget.js'), 'utf8'), {
  minify: true, charset: 'utf8', target: 'es2020',
  define: { __ADVPRO_POINTS__: JSON.stringify({enabled, pointsPerItem, includeSaleProducts, excludedProductIds}) }
});
if (Buffer.byteLength(widget.code) >= 6000) throw Error('Storefront widget exceeds 6 KB');

await writeFile(resolve(publicDir, 'customer-hub.html'), withHoneypot(await readFile(resolve(root, 'ui/customer-hub.html'), 'utf8')), 'utf8');
await cp(resolve(root, "assets"), resolve(publicDir, "assets"), { recursive: true });
/* advpro-minify-assets */
for (const entry of await readdir(resolve(publicDir, 'assets'))) {
  if (!entry.endsWith('.css')) continue;
  const cssPath = resolve(publicDir, 'assets', entry);
  try { const cssMin = await transform(await readFile(cssPath, 'utf8'), { loader:'css', minify:true, charset:'utf8' }); await writeFile(cssPath, cssMin.code, 'utf8'); }
  catch (err) { console.warn('css_minify_skip:', entry); }
}
await mkdir(resolve(publicDir, "icons"), { recursive: true });
await cp(resolve(root, "assets/icons/crunchyroll.svg"), resolve(publicDir, "icons/crunchyroll.svg"));
const browserModules = [
  'crunchyroll-session.js',
  'iso.css', 'iso-bar.js', 'iso-guide.js',
  'browser-context.js', 'in-app-browser.js', 'credential-reveal-client.js', 'seat-updates-client.js', 'otp-client.js','otp-status.js','proof-client.js', 'customer-security-log.js',
  'device-bind-client.js', 'device-dna.js', 'device-info.js', 'host-routing.js', 'loyalty-login-input.js', 'maintenance-status.js',
  'network-country.js', 'crunchyroll-context.js', 'official-app-launch.js', 'order-number.js', 'order-state.js', 'order-progress.js', 'lookup-format.js',
  'portal-credentials.js', 'portal-stepper.js', 'honeypot-client.js', 'service-product.js', 'session-log-client.js', 'review-tags.js', 'order-cards.js',
  'subscription-renewal-client.js', 'verified-resume.js', 'service-meta.js', 'quick-ops.js',
];
await mkdir(resolve(publicDir, "lib"), { recursive: true });
await writeFile(resolve(publicDir,'assets/temporary-totp.js'),localKeySource+'\n'+await readFile(resolve(root,'ui/temporary-totp.js'),'utf8'));
await Promise.all(browserModules.map(async file => {
  const srcPath = resolve(root, 'lib', file);
  const destPath = resolve(publicDir, 'lib', file);
  if (file.endsWith('.js')) {
    const out = await transform(await readFile(srcPath, 'utf8'), { loader:'js', minify:true, sourcemap:false, legalComments:'none', drop:['debugger'], charset:'utf8' });
    await writeFile(destPath, out.code, 'utf8');
  } else if (file.endsWith('.css')) {
    const out = await transform(await readFile(srcPath, 'utf8'), { loader:'css', minify:true, charset:'utf8' });
    await writeFile(destPath, out.code, 'utf8');
  } else {
    await cp(srcPath, destPath);
  }
}));
const storefront = file => readFile(resolve(root, 'ui/storefront',file),'utf8');
await writeFile(resolve(publicDir, 'lib/salla-product-points.js'), widget.code);
const css = async file => (await transform(await storefront(file), {loader:'css', minify:true, charset:'utf8'})).code;
const theme = await transform(await storefront('theme.js'), {
  minify: true, charset:'utf8', target:'es2020',
  define: {
    __NATIVE_CSS__:JSON.stringify((await css('native.css'))+(await css('product.css'))),
    __SECTION_CSS__:JSON.stringify(await css('sections.css')),
    __HOME__:JSON.stringify(await storefront('home.html')),
    __ABOUT__:JSON.stringify(await storefront('about.html')),
  }
});
const menu = await readFile(resolve(root,'ui/salla-account-menu.js'),'utf8');
const bundle = theme.code+'\n;'+(await transform(menu,{minify:true,charset:'utf8',target:'es2020'})).code;
await writeFile(resolve(publicDir, 'lib/salla-account-menu.js'),bundle);
const asset = (name,code) => JSON.stringify(name+"?v="+createHash("sha256").update(code).digest("hex").slice(0,12));
const boot = await transform(await storefront('boot.js'), {
  minify:true, charset:'utf8', target:'es2020',
  define:{__POINTS_FILE__:asset("salla-product-points.js",widget.code),__MENU_FILE__:asset("salla-account-menu.js",bundle),
    __CHROME_CSS__:JSON.stringify(await css('chrome.css')), __NOTICE__:JSON.stringify(await storefront('announcement.html'))}
});
if (Buffer.byteLength(boot.code) >= 6000) throw Error('Storefront loader exceeds 6 KB');
await writeFile(resolve(publicDir,'salla-points-widget.js'),boot.code);
for (const [srcFile, destFile] of [['ui/customer-hub.js','lib/customer-hub.js'],['ui/salla-storefront-loyalty.js','lib/salla-storefront-loyalty.js'],['ui/quick-view.js','lib/quick-view.js']]) {
  const out = await transform(await readFile(resolve(root, srcFile), 'utf8'), { loader:'js', minify:true, sourcemap:false, legalComments:'none', drop:['debugger'], charset:'utf8' });
  await writeFile(resolve(publicDir, destFile), out.code, 'utf8');
}
const currentPage = page("استعلام الطلب | أدفانسد برو", singleOrderHomeShell).replace('</head>', [
  '<meta property="og:title" content="دعوة خاصة من أدفانسد برو">',
  '<meta property="og:description" content="اكتشف الاشتراكات الرقمية في متجر أدفانسد برو واستلم بيانات طلبك عبر بوابتك الآمنة.">',
  '<meta property="og:image" content="https://advpro.app/assets/bawaba-logo.jpeg">',
  '<meta property="og:type" content="website"></head>'
].join(''));
const trackPage = page("متابعة الطلب | أدفانسد برو", orderTrackShell.replace("<!--lookup-nav-->", () => lookupNav).replace("<!--lookup-hero-->", () => lookupHero));
const customerBanner = `<style>.maintenance-banner{margin:16px auto;padding:13px 16px;border:1px solid #c2410c;border-radius:12px;background:#9a341233;color:#fed7aa;max-width:760px}</style>
<script>fetch('/api/public/system-settings').then(response=>response.ok?response.json():null).then(settings=>{
  if(!settings?.bannerActive)return;
  const banner=document.createElement('p');
  banner.className='maintenance-banner';
  banner.setAttribute('role','status');
  banner.textContent=settings.bannerMessage||'يجري حاليًا تحديث دوري للخدمة.';
  document.getElementById('portal')?.prepend(banner);
}).catch(()=>{});</script>`;
const adminAdditions = adminDashboard
  .replaceAll("location.pathname.startsWith('/admin')", "true")
  .replaceAll("location.pathname==='/admin'", "true")
  .replaceAll("location.href='/admin'", "location.href='/'");
const finishPage = (source, boot, injected, headStyle = '') => withHoneypot(source
  .replace("</head>", browserIcon + localFont + '<style>html.current-home body,html.current-track body{visibility:hidden}</style>' + boot + palette + quickOpsStyle + headStyle + "</head>")
  .replace(/html\.current-home body\s*\{\s*visibility:\s*visible\s*!important;?\s*\}/g, '')
  .replace("</body>", '<style>html.current-home body{visibility:visible!important}</style>' + injected + '<script type="module" src="/lib/quick-ops.js"></script></body>')
  .replace(/__STORE_URL__/g, process.env.PUBLIC_STORE_URL || "https://salla.sa"));
await writeFile(resolve(publicDir, "home.html"), withOrderProgress(finishPage(currentPage, currentHomeBoot, customerBanner + maintenanceMode + lookupBehavior, lookupStyle)), "utf8");
let cleanAdminAdditions = adminAdditions;
const adminScripts = [...adminAdditions.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
const adminHasUnsafe = adminScripts.some(([, attrs]) => /\bsrc\s*=|\btype\s*=\s*["']module["']|\bid\s*=|\bdata-/i.test(attrs));
if (!adminHasUnsafe && adminScripts.length > 0) {
  const minParts = [];
  for (const [, , sCode] of adminScripts) {
    if (!sCode.trim()) continue;
    const out = await transform(sCode, { loader:'js', minify:true, sourcemap:false, legalComments:'none', drop:['debugger'], charset:'utf8' });
    minParts.push(out.code);
  }
  await writeFile(resolve(dist, 'admin-dashboard.js'), minParts.join(';\n'), 'utf8');
  const lastIdx = adminScripts.length - 1;
  cleanAdminAdditions = '';
  let cursor = 0;
  adminScripts.forEach((m, idx) => {
    cleanAdminAdditions += adminAdditions.slice(cursor, m.index);
    cleanAdminAdditions += idx === lastIdx ? '<!--admin-dashboard-script-->' : '';
    cursor = m.index + m[0].length;
  });
  cleanAdminAdditions += adminAdditions.slice(cursor);
}
await writeFile(resolve(dist, "admin.html"), finishPage(adminShell, "", cleanAdminAdditions + "<style>" + await readFile(resolve(root, "ui/admin.css"), "utf8") + "</style>"), "utf8");
await writeFile(resolve(publicDir, "track.html"), withOrderProgress(withLogoutDeclaration(finishPage(trackPage, currentTrackBoot, maintenanceMode + orderTrack, lookupStyle + trackLoadingStyle)), trackSearchBoot), "utf8");
await writeFile(resolve(publicDir, "crunchyroll.html"), withOrderProgress(crunchyrollPortal, serviceSearchBoot('anime.advpro.app', 'crunchyroll')), "utf8");
await writeFile(resolve(publicDir, "chatgpt.html"), withOrderProgress(chatgptPortal, serviceSearchBoot('gpt.advpro.app', 'chatgpt')), "utf8");
await writeFile(resolve(publicDir, "seat-help.html"), withLogoutDeclaration(await readFile(resolve(root, "ui/seat-help.html"), "utf8"), true), "utf8");
await writeFile(resolve(publicDir, "compensate.html"), withOrderProgress(withLogoutDeclaration(compensatePortal), serviceSearchBoot('warranty.advpro.app', 'compensate')), "utf8");
const infoStyle = lookupStyle + navigationStyle;
for (const [name, info] of Object.entries(infoPages)) {
  const html = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="${portalThemeColor}"><title>${info.title} | أدفانسد برو</title>${localFont}${infoStyle}<script type="module" src="/lib/quick-view.js"></script></head><body><div class="single-home">${lookupNav.replace(' aria-current="page"', '')}<main class="info-main"><a class="info-back" href="/">→ العودة إلى بوابة الاستعلام</a><header class="info-intro"><span class="info-eyebrow">${info.eyebrow}</span><h1>${info.title}</h1><p>${info.description}</p></header><div class="info-content">${info.body}</div></main>${lookupFooter}</div></body></html>`;
  await writeFile(resolve(publicDir, `${name}.html`), html, 'utf8');
}
await writeFile(resolve(publicDir, "404.html"), '<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>404 | أدفانسد برو</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#071a35;color:#f8fafc;font-family:Tahoma,Arial,sans-serif;text-align:center}h1{font-size:4rem;margin:0;color:#ea580c}p{color:#cbd5e1}a{display:inline-block;margin-top:12px;padding:12px 20px;border-radius:12px;background:#ea580c;color:#fff;text-decoration:none;font-weight:700}</style><main><h1>404</h1><p>الصفحة غير موجودة.</p><a href="/">العودة إلى الاستعلام</a></main></html>', "utf8");
// Keep executable page code in same-origin files so script-src needs no unsafe-inline.
const scriptPattern = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
for (const file of [...(await readdir(publicDir)).filter(name => name.endsWith('.html')).map(name => resolve(publicDir, name)), resolve(dist, 'admin.html')]) {
  const html = await readFile(file, 'utf8');
  let rewritten = html;
  for (const match of html.matchAll(scriptPattern)) {
    const [, attributes, code] = match;
    if (/\bsrc\s*=/.test(attributes) || !code.trim()) continue;
    if (/\btype\s*=\s*["']module["']/i.test(attributes)) {
      const syntax = spawnSync(process.execPath, ['--input-type=module', '--check'], { input: code, encoding: 'utf8' });
      if (syntax.error) throw syntax.error;
      if (syntax.status !== 0) throw new Error("Invalid browser module in " + file + "\n" + syntax.stderr);
    }
    const isJsonScript = /\btype\s*=\s*["'](?:application\/(?:ld\+)?json)["']/i.test(attributes);
    if (isJsonScript) continue;
    const minInline = await transform(code, { loader:'js', minify:true, sourcemap:false, legalComments:'none', drop:['debugger'], charset:'utf8' });
    const finalCode = minInline.code;
    const digest = createHash('sha256').update(finalCode).digest('hex');
    await writeFile(resolve(publicDir, 'assets', `inline-${digest}.js`), finalCode, 'utf8');
    rewritten = rewritten.replace(match[0], () => `<script${attributes} src="/assets/inline-${digest}.js"></script>`);
  }
  const stylePattern = /<style\b([^>]*)>([\s\S]*?)<\/style>/gi;
  for (const styleMatch of [...rewritten.matchAll(stylePattern)]) {
    const [, sAttrs, sCode] = styleMatch;
    if (!sCode.trim()) continue;
    try { const minCss = await transform(sCode, { loader:'css', minify:true, charset:'utf8' }); rewritten = rewritten.replace(styleMatch[0], () => `<style${sAttrs}>${minCss.code}</style>`); }
    catch { console.warn('inline_css_minify_skip:', file); }
  }
  if (rewritten !== html) await writeFile(file, rewritten, 'utf8');
}
console.log(`Built ${dist} and ${publicDir}`);
