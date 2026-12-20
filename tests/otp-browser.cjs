const fs=require('node:fs'),assert=require('node:assert/strict'),{chromium}=require('../../portal-tools/node_modules/playwright-core');
(async()=>{
const b=await chromium.launch({channel:'chrome',headless:true});
let page;
try{
page=await b.newPage({viewport:{width:390,height:844}});
let windowStarted=false;
page.setDefaultTimeout(15000);
const pageErrors=[];page.on('pageerror',e=>pageErrors.push(e.stack||e.message));
const order={id:'fixture',order_number:'54321',service_type:'crunchyroll',product_name:'Crunchyroll',status:'delivered',salla_status:'completed',device_verified:true,credentials_available:true,auth_mode:'otp',otp_consent:{consent_version:2,consent_text_hash:'hash',consent_text:'١. الملف\n٢. التطبيق\n٣. حماية الحساب'},trusted_device:{name:'iOS'},streaming_seat:{available:true},expires_at:'2030-01-01T00:00:00Z'};
await page.route('**/*',route=>{
const u=new URL(route.request().url());
if(u.pathname.startsWith('/api/')){
const action=u.searchParams.get('_route');
if(action==='vault-reveal'){
const d=route.request().postDataJSON();
assert.equal(d.consent_text_hash,'hash');assert.equal(d.accepted,true);
return route.fulfill({json:{auth_mode:'otp',account_email:'fixture@example.test',profile_name:'2',profile_pin:'0034',expiresIn:300,remaining:3,quota:3,allow_browser_login:false}});
}
if(action==='request-otp'){windowStarted=true;return route.fulfill({json:{status:'waiting',seconds:300}})}
if(action==='poll-otp')return route.fulfill({json:windowStarted?{status:'revealed',otp_code:'012345'}:{status:'ready_primary'}});
if(action==='verify-otp-device')return route.fulfill({json:{status:'ok'}});
return route.fulfill({headers:{'x-device-bind-anchor':'fixture'},json:{allowed:true,order,actions:{},events:[],status:'ok'}});
}
const f='public'+(route.request().isNavigationRequest()?'/crunchyroll.html':u.pathname);
return fs.existsSync(f)&&fs.statSync(f).isFile()?route.fulfill({path:f}):route.abort();
});
await page.goto('https://anime.advpro.app/test-order-token-0000#open=1.'+'a'.repeat(64));
try{
let otpCalls=0;page.on('request',request=>{if(/(?:request|poll)-otp/.test(request.url()))otpCalls++});
assert.equal(otpCalls,0);
await page.waitForSelector('#currentDeviceMode:visible');
await page.click('#currentDeviceMode');
await page.fill('#crunchyPhoneLast4','4567');
assert.equal(await page.locator('#credentialGate button').isDisabled(),true);
await page.check('[data-vault-consent]');
await page.click('#credentialGate button');
assert.equal(otpCalls,0,'OTP must stay locked until the viewing device is approved');
await page.click('#confirmDevice');
await page.waitForTimeout(200);
assert.ok(otpCalls>0);
await page.click('[data-request]');
await page.waitForSelector('[data-value]:visible');
assert.equal(await page.textContent('[data-value]'),'012345');
assert.equal(await page.locator('#accountPassword').count(),0);
console.log('OTP browser passed');
assert.deepEqual(pageErrors,[]);
}catch(error){console.error(error);throw error}finally{console.log((await page.innerText('body')).slice(-800))}
}finally{await page?.close();await b.close()}
})();
