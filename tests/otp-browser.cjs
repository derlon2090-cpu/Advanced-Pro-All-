const fs=require('node:fs'),assert=require('node:assert/strict'),{chromium}=require(require.resolve('playwright-core',{paths:[__dirname,__dirname+'/../../portal-tools',__dirname+'/../../../portal-tools']}));
(async()=>{
const forge=require('node-forge'),pk=forge.pki,keys=pk.rsa.generateKeyPair(2048);
const cert=pk.createCertificate(),name=[{name:'commonName',value:'TEST ONLY'}];
cert.publicKey=keys.publicKey;cert.serialNumber='01';cert.setSubject(name);cert.setIssuer(name);
cert.validity.notAfter=new Date(Date.now()+3600000);cert.sign(keys.privateKey,forge.md.sha256.create());
process.env.PROOF_P12_PASSWORD='fixture';
process.env.DEVICE_BINDING_SECRET='fixture-test';
process.env.PROOF_P12_BASE64=forge.util.encode64(forge.asn1.toDer(forge.pkcs12.toPkcs12Asn1(keys.privateKey,[cert],'fixture',{algorithm:'3des'})).getBytes());
const {signedPdf}=await import('../lib/proof-pdf.js');
const documentBytes=await signedPdf('fixture',{order_id:'fixture',order_number:'54321',profile_number:2,customer_name:'اختبار'},[],
  [{order_id:'fixture',device:'iOS',location:'الرياض',login:'2026-12-21T13:08:00Z'}],{status:'MATCH'},'a'.repeat(64));
assert.ok(documentBytes.includes('/ByteRange'));
const b=await chromium.launch({...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'}),headless:true,args:['--disable-gpu','--renderer-process-limit=2']});
let page;
try{
page=await b.newPage({viewport:{width:390,height:844}});
let releaseRequest;
const nonce='b'.repeat(64);
const updates={key:'sb_publishable_fixture',topic:require('crypto').createHash('sha256').update(nonce).digest('hex')};
let socket;
await page.routeWebSocket('wss://tfnhetjuteptcopgwtoj.supabase.co/**',ws=>{
  ws.onMessage(raw=>{
    const msg=JSON.parse(String(raw));
    if(msg.event==='phx_join'){
      assert.equal(msg.topic,'realtime:'+updates.topic);
      socket=ws;
    }
    ws.send(JSON.stringify({...msg,event:'phx_reply',payload:{status:'ok'}}));
  });
});
const holdRequest=new Promise(resolve=>{releaseRequest=resolve});
let vaultOpens=0,windowStarted=false, empty=0, scenario='waiting';
page.setDefaultTimeout(30000);
const cards=[];
async function capture(state){
  const panel=page.locator('.otp-step[data-state="'+state+'"]');
  await panel.waitFor({state:'visible'});
  console.log('OTP state:',state);
  assert.ok(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'Overflow in '+state);
  if(process.env.OTP_PREVIEW)cards.push(await panel.evaluate(async el=>{
    const clone=el.cloneNode(true);
    return clone.outerHTML;
  }));
}
const pageErrors=[];page.on('pageerror',e=>pageErrors.push(e.stack||e.message));
const order={account_mode:'shared',geo_status:{country:'SA',registeredCountry:'SA',sallaMatches:true,matches:true},session_proof:{observed_context:'Linux / Chrome'},id:'fixture',order_number:'54321',service_type:'crunchyroll',product_name:'Crunchyroll',status:'delivered',salla_status:'completed',device_verified:true,credentials_available:true,auth_mode:'otp',otp_consent:{consent_version:2,consent_text_hash:'hash',consent_text:'١. الملف\n٢. التطبيق\n٣. حماية الحساب'},trusted_device:{name:'iOS'},streaming_seat:{available:true},expires_at:'2030-01-01T00:00:00Z'};
await page.route('**/*',async route=>{
if(route.request().url()==='about:blank')return route.continue();
const u=new URL(route.request().url());
if(u.pathname.startsWith('/api/')){
if(u.searchParams.get('view')==='banner-location')return route.fulfill({json:order.geo_status});
const routeName=u.searchParams.get('_route');
if(routeName==='poll-otp')assert.ok(windowStarted,'poll-otp requires a requested code');
const action=routeName==='restore-otp'?'poll-otp':routeName;
if(action==='vault-reveal'){
  vaultOpens++;
const d=route.request().postDataJSON();
if(scenario==='stale'&&d.consent_text_hash==='hash')return route.fulfill({status:403,json:{status:'consent_required',otp_consent:{consent_version:5,consent_text_hash:'current',consent_text:'الإقرار المحدث'}}});
if(scenario==='stale')scenario='restored';
assert.equal(d.consent_text_hash,scenario==='restored'?'current':'hash');assert.equal(d.accepted,true);
return route.fulfill({json:{updates:scenario==='countdown'?updates:undefined,auth_mode:'otp',account_email:'fixture@example.test',profile_name:'2',profile_pin:'0034',expiresIn:300,remaining:3,quota:3,allow_browser_login:false}});
}
if(action==='submit-otp-reset')throw Error('Unexpected public reset request');
if(action==='proof-challenge')return route.fulfill({json:{ticket:'record-fixture'}});
if(action==='order-proof'){
  assert.equal(route.request().postDataJSON().ticket,'record-fixture');
  return route.fulfill({contentType:'application/pdf',body:documentBytes});
}
if(action==='poll-otp'&&scenario.startsWith('login_confirmed_reset_'))return route.fulfill({json:{
  status:scenario,otp_code:'123456',message:'تصفير',reported_device_os:'iOS',reported_location:'الرياض',confirmed_at:'2026-12-21T13:22:00Z'}});
if(action==='poll-otp'&&scenario==='alert')return route.fulfill({json:{status:'blocked_browser',message:'وصل إشعار بدخول من متصفح. استخدم تطبيق Crunchyroll الرسمي على جهازك المعتمد.'}});
if(action==='poll-otp'&&scenario==='final')return route.fulfill({json:{status:'login_confirmed_final',primary_login_used:true,reset_login_used:true,reported_device_os:'iOS',reported_location:'الرياض',confirmed_at:'2026-12-21T13:22:00Z'}});
if(action==='cancel-otp'){
  assert.equal(route.request().postDataJSON().window_started_at,'2026-12-21T08:00:00Z');
  windowStarted=false;
  return route.fulfill({json:{status:'ready_primary'}});
}
if(action==='poll-otp'&&scenario==='shared')return route.fulfill({status:409,json:{status:'busy_lock',retry_after_seconds:105}});
if(action==='request-otp'){await holdRequest;windowStarted=true;if(scenario==='timeout')empty++;return route.fulfill({json:{status:'waiting',seconds:180,window_started_at:'2026-12-21T08:00:00Z'}})}
if(action==='poll-otp'&&scenario==='timeout'&&windowStarted)return route.fulfill({json:{
  status:empty===1?'expired_retryable':'expired_cooldown',empty_window_retries:empty
}});
if(action==='poll-otp'&&windowStarted&&scenario==='waiting')return route.fulfill({json:{status:'waiting',seconds:180,window_started_at:'2026-12-21T08:00:00Z'}});
if(action==='poll-otp'&&scenario==='countdown'){
  scenario='by_expiry';
  return route.fulfill({json:{status:'revealed',otp_code:'123456',otp_expires_at:new Date(Date.now()+2000),server_now:new Date(),report_available:true}});
}
if(action==='poll-otp'&&scenario==='by_expiry')return route.fulfill({json:{status:'code_confirmed_and_logged',confirmed_at:new Date(),report_available:true}});
if(action==='poll-otp'&&scenario==='confirmed')return route.fulfill({json:{status:'login_confirmed',primary_login_used:true,reported_device_os:'iOS',reported_location:'الرياض',confirmed_at:'2026-12-21T13:08:00Z'}});
if(action==='poll-otp'&&scenario==='approved')return route.fulfill({json:{status:'ready_primary',primary_login_used:true}});
if(action==='poll-otp'&&scenario==='updated')return route.fulfill({json:{status:'revealed',otp_code:'987654',code_updated:true,reported_device_os:'iOS'}});
if(action==='poll-otp'&&scenario==='down')return route.fulfill({status:503,json:{status:'unavailable'}});
if(action==='correct-platform-otp'){
  assert.equal(scenario,'mismatch');
  assert.deepEqual(route.request().postDataJSON(),{confirm_android:true});
  scenario='corrected';
  return route.fulfill({json:{status:'corrected'}});
}
if(action==='poll-otp'&&scenario==='mismatch')return route.fulfill({status:403,json:{status:'blocked_device_mismatch',android_correction:'available',device_comparison:{expected:'linux',attempted:'android',corrected:false}}});
if(action==='poll-otp')return route.fulfill({json:windowStarted?{status:'revealed',otp_code:'012345',reported_device_os:'iOS',reported_location:'الرياض'}:{status:'ready_primary'}});
if(action==='verify-otp-device')return route.fulfill({json:{status:'ok'}});
// Only an Android/Linux browser can receive this correction offer.
if(scenario==='mismatch')return route.fulfill({headers:{'x-device-bind-anchor':'fixture'},
  json:{allowed:true,order:{...order,trusted_device:{name:'Linux'}},actions:{supportWhatsapp:'966500000000'},events:[],status:'ok'}});
return route.fulfill({headers:{'x-device-bind-anchor':'fixture'},json:{allowed:true,order,actions:{supportWhatsapp:'966500000000'},events:[],status:'ok'}});
}
const f='public'+(route.request().isNavigationRequest()?'/crunchyroll.html':u.pathname);
return fs.existsSync(f)&&fs.statSync(f).isFile()?route.fulfill({path:f}):route.abort();
});
await page.goto('https://anime.advpro.app/test-order-token-0000#open=1.'+'a'.repeat(64));
try{
let otpCalls=0;page.on('request',request=>{if(/(?:request|restore|poll)-otp/.test(request.url()))otpCalls++});
assert.equal(otpCalls,0);
await page.waitForSelector('#currentDeviceMode:visible');
await capture('locked');
for(const width of [320,390]){
  await page.setViewportSize({width,height:844});
  if(process.env.OTP_PREVIEW)await page.screenshot({path:'otp-locked-'+width+'.png',fullPage:true});
  assert.ok(await page.evaluate(()=>{
    const cells=[...document.querySelectorAll('.otp-display span')];
    return cells.length===4&&cells.every(c=>c.offsetTop===cells[0].offsetTop&&c.clientWidth>=22);
  }));
}
await page.click('#currentDeviceMode');
await page.fill('#crunchyPhoneLast4','4567');
assert.equal(await page.locator('#credentialGate button').isDisabled(),true);
await page.check('[data-vault-consent]');
await page.click('#credentialGate button');
assert.equal(otpCalls,0,'OTP must stay locked until the viewing device is approved');
await page.click('#confirmDevice');

await page.waitForSelector('[data-state="ready_primary"] [data-request]:enabled');
assert.ok(otpCalls>0);
await capture('ready_primary');
for(const width of [1280,768,320,375,390]){
  await page.setViewportSize({width,height:844});
  await page.mouse.move(1,1);
  await page.evaluate(()=>document.fonts.ready);
  await page.waitForTimeout(350);
  const [panel,log,title,device,warranty,help,vault]=await page.evaluate(()=>['.otp-step','#sessionActivity','.hero h1','.device-card','.warranty-note','#crunchyroll-help','.vault-card'].map(s=>document.querySelector(s).getBoundingClientRect().toJSON()));
  if(process.env.OTP_PREVIEW)await page.screenshot({path:'otp-page-'+width+'.png',fullPage:true});
  const overflow=await page.evaluate(()=>[...document.querySelectorAll('.details-columns>.card,.otp-step,.order-strip')].flatMap(el=>{
    const box=el.getBoundingClientRect();
    return Array.from(el.children).filter(c=>c.clientWidth&&c.getBoundingClientRect().width>0&&(c.getBoundingClientRect().left<box.left-1||c.getBoundingClientRect().right>box.right+1)).map(c=>c.id||c.className);
  }));
  assert.deepEqual(overflow,[],'Overflow at '+width+': '+overflow.join(','));
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  assert.ok(await page.locator('#profilePin').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  assert.ok(await page.evaluate(()=>Math.abs(document.querySelector('#profileName').offsetTop-document.querySelector('#profilePin').offsetTop)<3));
  assert.ok(await page.locator('.otp-step em').evaluate(el=>el.offsetHeight<35));

  assert.ok(log.y>=panel.bottom-1);
  assert.equal(await page.isVisible('#seatRenewal'),false);
  assert.equal(await page.locator('#observedBrowser').textContent(),'Linux / Chrome');
  assert.ok(await page.locator('#geoBadge').evaluate(el=>el.clientHeight<40),'Wrapped country at '+width);
  assert.doesNotMatch(await page.innerText('.hero-status'),/تأكيد الجلسة/);
  assert.equal(await page.locator('#helpLink, .warranty-note a[href*="warranty.advpro.app"]').count(),0);
  assert.equal(await page.locator('.warranty-note #showViolations').count(),1);
  assert.equal(await page.locator('.warranty-note #securityLogLink[href="#securityLog"]').count(),1);
  assert.ok(await page.evaluate(()=>['.session-log-heading h2','.warranty-note summary','#crunchyroll-help summary','[data-request]'].every(s=>getComputedStyle(document.querySelector(s),'::before').maskImage.includes('svg'))));
  for(const selector of ['.warranty-note','#crunchyroll-help']){
    const card=page.locator(selector);
    assert.equal(await card.evaluate(el=>el.open),width>=900);
    if(width<900){
      await card.locator('summary').click();
      assert.ok(await card.locator('p').first().isVisible());
      await card.locator('summary').click();
      assert.ok(!await card.locator('p').first().isVisible());
    }
  }
  assert.ok(await page.isVisible('#sessionActivity .session-log-list'));
  if(width>=900){
    assert.ok(await page.locator('#detailsFooter').evaluate(el=>el.offsetHeight<=68));
    assert.ok(vault.x>device.x&&device.x>panel.x&&log.x>warranty.x&&warranty.x>help.x);
    assert.ok(Math.abs(device.bottom-panel.bottom)<2 && Math.abs(vault.bottom-panel.bottom)<2);
    assert.ok([help,warranty].every(r=>Math.abs(r.y-log.y)<2&&Math.abs(r.height-log.height)<2));
  }else{
    assert.ok(vault.x>device.x&&Math.abs(vault.top-device.top)<2&&vault.bottom<=panel.top&&device.bottom<=panel.top&&log.bottom<=warranty.top&&warranty.bottom<=help.top);
  }
  assert.ok(Math.abs(title.x+title.width/2-width/2)<3);
}
await page.click('[data-request]');
await page.waitForSelector('[data-sync][data-opening]:visible');
async function assertSpinner(){
  const spin=page.locator('[data-sync] svg');
  await spin.evaluate(el=>{
    const animation=getComputedStyle(el);
    if(animation.animationName!=='otp-spin'||animation.animationPlayState!=='running')throw Error('Expected running OTP spinner, got '+animation.animationName);
  });
  const rotation=await spin.evaluate(el=>getComputedStyle(el).transform);
  await page.waitForFunction(before=>getComputedStyle(document.querySelector('[data-sync] svg')).transform!==before,rotation);
}
await assertSpinner();
releaseRequest();
await page.waitForSelector('[data-state="waiting"] [data-sync]:visible');
await assertSpinner();
await capture('waiting');
assert.equal(await page.isVisible('[data-request]'),false);
scenario='success';
await page.waitForSelector('[data-value]:visible');
assert.equal(await page.textContent('[data-value]'),'012 345');
assert.equal(await page.locator('#accountPassword').count(),0);
await capture('revealed');
assert.equal(await page.textContent('[data-otp-panel] [data-badge]'),'تم تأكيد الكود');
await reopen('updated');
await page.waitForFunction(()=>document.querySelector('[data-value]').textContent==='987 654');
assert.ok(await page.isVisible('[data-updated]'));
assert.match(await page.innerText('[data-code-countdown]'),/\d\d:\d\d/);
await reopen('confirmed');
await capture('login_confirmed');
assert.equal(await page.textContent('[data-value]'),'');
assert.equal(await page.isVisible('[data-request]'),false);
await page.waitForSelector('[data-login-record] [data-download-proof]:visible');
assert.doesNotMatch(await page.innerText('[data-otp-panel]'),/تصفير|محاولة إضافية/);
async function reopen(mode){
scenario=mode;windowStarted=false;
await page.goto('about:blank');
await page.goto('https://anime.advpro.app/test-order-token-0000#open=1.'+'a'.repeat(64));
await page.click('#currentDeviceMode');
await page.fill('#crunchyPhoneLast4','4567');
await page.check('[data-vault-consent]');
await page.click('#credentialGate button');
await page.click('#confirmDevice');
}
async function verifyRecord(){
  const panel=page.locator('[data-otp-panel]');
  await page.waitForSelector('[data-state="login_confirmed"] [data-download-proof]:visible');
  assert.equal(await panel.locator('[data-download-proof]').count(),1);
  assert.equal(await panel.locator('[data-request]').isVisible(),false);
  assert.equal(await panel.locator('[data-value]').textContent(),'');
  const text=await panel.innerText();
  assert.doesNotMatch(text,/تصفير|محاولة إضافية|123456/);
  for(const fragment of ['54321','المقعد 2','الرياض','iOS','تم تأكيد'])assert.ok(text.includes(fragment),fragment);
  const [download]=await Promise.all([page.waitForEvent('download'),panel.locator('[data-download-proof]').click()]);
  assert.deepEqual(fs.readFileSync(await download.path()),documentBytes);
  console.log('Verified PDF:',scenario);
}
if(process.env.OTP_RECORD_PREVIEW){
  const panel=page.locator('[data-otp-panel]');
  for(const width of [320,1280,390]){
    await page.setViewportSize({width,height:900});
    await panel.screenshot({path:process.env.OTP_RECORD_PREVIEW.replace('mobile',width===390?'mobile':String(width)),animations:'disabled'});
    assert.ok(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'Record overflow at '+width);
  }
}
await verifyRecord();
for(const mode of ['final','login_confirmed_reset_available','login_confirmed_reset_unavailable']){
  await reopen(mode);
  await verifyRecord();
}
await reopen('countdown');
await page.waitForSelector('[data-state="revealed"] [data-code-countdown]:visible');
assert.match(await page.innerText('[data-code-countdown]'),/ينتهي خلال 00:0[12]/);
const afterDelivery=[];
const observe=req=>{if(/(?:poll|request|status|restore)-otp/.test(req.url()))afterDelivery.push(req.url())};
page.on('request',observe);
await page.waitForSelector('[data-state="receipt"] [data-download-proof]:visible');
page.off('request',observe);
assert.deepEqual(afterDelivery,[]);
assert.match(await page.innerText('[data-otp-panel]'),/تم استلام الكود/);
assert.equal(await page.textContent('[data-otp-panel] [data-badge]'),'تم تأكيد الاستلام');
assert.equal(await page.textContent('#stepOtp .step-label'),'تم تأكيد الاستلام');
assert.doesNotMatch(await page.innerText('[data-otp-panel]'),/تحديث حالة الدخول|إشعار كرانشي|تأكيد وصول الكود والدخول/);
assert.equal(await page.textContent('[data-value]'),'');
assert.equal(await page.isVisible('[data-request]'),false);
assert.equal(await page.isVisible('#seatRenewal'),true);
assert.equal(await page.getAttribute('#seatRenewal a','href'),'https://advanced-pro.com/NAZdzZV');
for(const width of [360,768,1280]){
  await page.setViewportSize({width,height:900});
  assert.ok(await page.evaluate(()=>document.querySelector('#seatRenewal').getBoundingClientRect().top>=document.querySelector('#sessionActivity').getBoundingClientRect().bottom&&document.documentElement.scrollWidth<=innerWidth+1));
  if(process.env.AP_RENEW_PREVIEW)for(const selector of ['.hero-status','#seatRenewal'])await page.locator(selector).screenshot({path:process.env.TEMP+'/renew-'+width+selector.slice(1)+'.png',animations:'disabled'});
}
// A receipt in an already-open tab must become ready without starting an attempt.
assert.ok(socket);
const views=[];
const trackView=req=>{if(/(?:request|restore|poll)-otp/.test(req.url()))views.push(req)};
page.on('request',trackView);
const signal=nonce=>socket.send(JSON.stringify({event:'broadcast',topic:'realtime:'+updates.topic,payload:{event:'change',payload:{nonce}}}));
scenario='approved';
signal('a'.repeat(64));
await page.waitForTimeout(150);
assert.equal(views.length,0);
signal(nonce);signal(nonce);
await page.waitForSelector('[data-state="ready_primary"] [data-request]:enabled');
assert.equal(views.length,1);
assert.equal(await page.isVisible('#seatRenewal'),false);
assert.match(views[0].url(),/restore-otp/);
assert.equal(views[0].postDataJSON().view_only,true);
assert.equal(await page.isVisible('[data-login-record]'),false);
assert.equal(await page.isVisible('[data-value]'),false);
assert.equal(windowStarted,false);
page.off('request',trackView);
console.log('Verified live seat refresh with no window consumption');
await reopen('by_expiry');
await page.waitForSelector('[data-state="receipt"] [data-download-proof]:visible');
console.log('Verified automatic receipt and restored receipt');
await reopen('approved');
await capture('ready_primary');
assert.ok(await page.isEnabled('[data-request]'));
assert.doesNotMatch(await page.innerText('[data-otp-panel]'),/تصفير|محاولة إضافية/);
await reopen('down');
await page.waitForSelector('[data-state="error"] [data-request]:enabled');
assert.match(await page.locator('[data-request]').evaluate(button=>getComputedStyle(button).backgroundImage),/linear-gradient/);
scenario='confirmed';
await page.click('[data-request]');
await page.waitForSelector('[data-state="login_confirmed"] [data-download-proof]:visible');
scenario='stale';
await page.goto('about:blank');
await page.goto('https://anime.advpro.app/test-order-token-0000#open=1.'+'a'.repeat(64));
await page.click('#currentDeviceMode');
await page.fill('#crunchyPhoneLast4','4567');
await page.check('[data-vault-consent]');
await page.click('#credentialGate button');
await page.waitForSelector('[data-vault-consent][data-hash="current"]');
assert.equal(await page.isChecked('[data-vault-consent]'),false);
assert.equal(await page.inputValue('#crunchyPhoneLast4'),'4567');
await page.check('[data-vault-consent]');
await page.click('#credentialGate button');
await page.waitForSelector('#credentialFields:visible');
await reopen('mismatch');
await page.waitForSelector('[data-state="blocked_device_mismatch"] [data-request]:enabled');
assert.equal(await page.textContent('[data-value]'),'');
assert.match(await page.innerText('[data-notice]'),/لاختلاف الجهاز/);
assert.equal(await page.textContent('[data-expected]'),'Linux');
assert.equal(await page.textContent('[data-attempted]'),'Android');
assert.ok(await page.isVisible('[data-device-comparison]'));
await page.click('[data-fix-open]');
assert.ok(await page.isDisabled('[data-fix-apply]'));
await page.click('[data-fix-cancel]');
assert.equal(scenario,'mismatch');
await page.click('[data-fix-open]');
await page.check('[data-fix-check]');
await page.click('[data-fix-apply]');
await page.waitForSelector('[data-state="ready_primary"] [data-request]:enabled');
assert.ok(await page.isHidden('[data-platform-fix]'));
assert.equal(await page.textContent('[data-device]'),'Android');
assert.equal(scenario,'corrected');
scenario='waiting';
await page.click('[data-request]');
await page.waitForSelector('[data-state="waiting"]');
assert.ok(await page.isHidden('[data-device-comparison]'));
await reopen('shared');
await capture('busy_lock');
assert.ok(await page.isDisabled('[data-request]'));
assert.match(await page.innerText('[data-detail]'),/01:4[45]/);
await reopen('waiting');
await page.click('[data-state="ready_primary"] [data-request]:enabled');
await page.click('[data-state="waiting"] [data-cancel-window]');
await page.waitForSelector('[data-state="ready_primary"] [data-request]:enabled');
await reopen('timeout');
const beforeRetry=vaultOpens;
await page.click('[data-state="ready_primary"] [data-request]:enabled');
await page.waitForSelector('[data-state="expired_retryable"] [data-request]:enabled');
await capture('expired_retryable');
assert.equal(await page.isVisible('[data-support]'),false);
await page.click('[data-request]');
await page.waitForSelector('[data-state="expired_cooldown"] [data-support]:visible');
assert.equal(await page.isVisible('[data-request]'),false);
assert.equal(empty,2);
assert.equal(vaultOpens,beforeRetry);
await capture('expired_cooldown');
await page.evaluate(()=>{window.open=url=>{window.supportURL=url}});
await page.click('[data-support]');
assert.ok((await page.evaluate(()=>decodeURIComponent(window.supportURL))).includes('54321'));
await reopen('alert');
await capture('blocked_browser');
assert.doesNotMatch(await page.innerText('.otp-step'),/تجميد|إلغاء الضمان/);
assert.ok(await page.isEnabled('[data-request]'));
assert.ok(await page.isVisible('[data-support]'));
assert.equal(await page.textContent('[data-value]'),'');
if(process.env.OTP_PREVIEW){
  await page.setViewportSize({width:884,height:1600});
  await page.evaluate(cards=>{
    const sheet=document.createElement('div');
    sheet.className='otp-column';
    sheet.style.cssText='position:absolute;top:0;right:0;z-index:99999;background:#0b0f19;display:grid;grid-template-columns:repeat(2,410px);align-items:start;width:884px;gap:26px 20px;padding:22px;direction:rtl';
    sheet.id='preview';
    sheet.innerHTML=[0,1,2,3,10,4,5,6,7,8,9,11,12].map(i=>'<div class="otp-column">'+cards[i]+'</div>').join('');
    for(const column of sheet.children)column.style.gridArea='auto';
    sheet.querySelector('progress').value=180;
    document.body.append(sheet);
    if(sheet.firstElementChild.clientWidth!==410)throw Error('Invalid gallery grid');
  },cards);
  if(process.env.OTP_DEMO_PATH){
    const portal=fs.readFileSync('ui/crunchyroll-portal.html','utf8');
    const css=portal.slice(portal.indexOf('.otp-column{'),portal.indexOf('</style>',portal.indexOf('.otp-column{')));
    const face=lang=>'@font-face{font-family:Cairo;src:url(data:font/woff2;base64,'+fs.readFileSync('public/assets/fonts/Cairo-'+lang+'.woff2').toString('base64')+') format("woff2");font-weight:100 1000}';
    const sample=await page.locator('#preview').evaluate(el=>Array.from(el.children,card=>card.outerHTML).join(''));
    fs.writeFileSync(process.env.OTP_DEMO_PATH,'<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>استلام كود الدخول</title><style>'+face('Arabic')+face('Latin')+'*{box-sizing:border-box}body{background:#0b0f19;color:#fff;margin:0;font-family:Cairo,sans-serif}'+css+'main.otp-column>.otp-column{grid-area:auto}main.otp-column{container-type:normal;margin:30px auto;padding:12px;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,360px),1fr));gap:20px;max-width:880px;align-items:start}h1,p{text-align:center;margin:0}h1{font-size:1.24rem;margin-top:24px}body>p{color:#acb4c8;font-size:.86rem}main p{text-align:right}</style><h1>حالات استلام كود الدخول</h1><p>معاينة ببيانات تجريبية · الأزرار للعرض فقط</p><main class="otp-column">'+sample+'</main></html>');
  }
  await page.waitForTimeout(1100);
  await page.locator('#preview').screenshot({path:'otp-states.png',animations:'disabled'});
}
console.log('OTP browser passed');
assert.deepEqual(pageErrors,[]);
}catch(error){releaseRequest();console.error(error);throw error}
}finally{await b.close()}
})();
