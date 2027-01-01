import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';

const operations=await readFile(new URL('../api/admin/operations.js',import.meta.url),'utf8');
const branch=operations.split("action === 'save_settings') {")[1].split("} else if (action === 'save_imap_settings'")[0];

test('settings keep one navigation strip and render only the selected workspace',async()=>{
  const html=await readFile(new URL('../ui/admin-dashboard.html',import.meta.url),'utf8');
  const code=html.slice(html.indexOf('function renderSettingsV2()'),html.indexOf('function radarRelativeTime'));
  const tabs=['mail','maintenance','operations','loyalty','links'];
  const buttons=tabs.map(settingsTab=>{
    const classes=new Set();
    return {dataset:{settingsTab},parentElement:{scrollWidth:800,clientWidth:800},
      classList:{toggle:(name,on)=>on?classes.add(name):classes.delete(name),contains:name=>classes.has(name)},
      setAttribute(name,value){this[name]=value}};
  });
  let builds=0,workspace;
  function createElement(){
    return {setAttribute(){},replaceWith(next){workspace=next}};
  }
  const panel={
    set innerHTML(markup){builds++;workspace=createElement();assert.equal(markup.match(/data-settings-tab=/g).length,5)},
    querySelectorAll:()=>buttons,querySelector:()=>workspace
  };
  const calls=[];
  const context={document:{getElementById:()=>panel,createElement},state:{data:{settings:{}}},icon:()=>'',clearInterval};
  ['Mail','Maintenance','Operation','Loyalty','Links'].forEach((name,i)=>{
    context['render'+name+'Settings']=target=>{assert.equal(target,workspace);calls.push(tabs[i])};
  });
  runInNewContext(code+';renderSettingsV2()',context);
  for(const button of buttons){
    button.onclick();
    assert.deepEqual(buttons.filter(b=>b['aria-pressed']==='true'),[button]);
  }
  assert.deepEqual(calls,tabs);
  assert.equal(builds,1);
});

test('settings tabs only update their own submitted fields',async()=>{
  for(const settings of [
    {auto_assignment_paused:false,digest_email:'ops@example.com'},
    {referral_coupon_type:'percentage',referral_coupon_amount:10,referral_coupon_expiry_days:3},
    {upsell_enabled:false,renewal_store_url:'https://example.com/'}
  ]){
    let patch;
    const db=async(path,options)=>{
      assert.equal(options.method,'PATCH');
      patch=JSON.parse(options.body);
      return {ok:true};
    };
    await runInNewContext('(async()=>{let result;'+branch+'})()',{settings,db,URL});
    delete patch.updated_at;
    assert.deepEqual(patch,settings);
  }
});

test('admin loads the protected dashboard and rejects incomplete data',async()=>{
  const html=await readFile(new URL('../ui/admin-dashboard.html',import.meta.url),'utf8');
  assert.doesNotMatch(html,/Gemini_Generated_Image|ap-ui-1440|ap-ui-390|admin-preview\.html/);
  const code=html.slice(html.indexOf('async function readDashboard'),html.indexOf('async function load()'));
  let data={orders:[{id:'order-id'}],accounts:[],settings:{}};
  const api=async(url,options)=>{
    assert.equal(url,'/api/admin/operations');
    assert.equal(options.cache,'no-store');
    return data;
  };
  const read=runInNewContext(code+';readDashboard',{api});
  assert.equal(await read(),data);
  data={};
  await assert.rejects(read(),/غير مكتملة/);
});

test('confirmed Gmail intake is single only and displays the selected inventory status',async()=>{
  const html=await readFile(new URL('../ui/admin-dashboard.html',import.meta.url),'utf8');
  const picker=html.slice(html.indexOf('function enhanceConfirmedGmailPicker()'),html.indexOf('new MutationObserver(enhanceConfirmedGmailPicker)'));
  assert.match(picker,/apAddConfirmedGmail/);
  assert.doesNotMatch(picker,/otpBulk|otpImport|استيراد جماعي|contenteditable/);
  assert.doesNotMatch(html,/apConfirmedGmailPassword/);
  assert.match(picker,/id="apConfirmedImapPass" type="password"/);
  assert.equal(picker.match(/<input/g)?.length,1);
  const save=html.slice(html.indexOf("closest('#apAddConfirmedGmail')"),html.indexOf('var savedSelect='));
  assert.match(save,/entries:email,serviceType:'crunchyroll'/);
  assert.doesNotMatch(save.split("action:'bulk_import'")[1].split('\n')[0],/password|cleanImap/i);
  assert.match(save,/action:'connect_imap',accountId:savedAccount.id,appPassword:cleanImap/);
  const select={value:''},output={replaceChildren(){}};
  const state={data:{accounts:[{mailbox_alias:'user@gmail.com',service_type:'crunchyroll',imap_configured:true}]}};
  const show=runInNewContext(html.slice(html.indexOf('function findActiveCrunchyrollAccount('),html.indexOf('var confirmedImapState ='))+';showConfirmedGmailStatus',{
    state,document:{getElementById:id=>id==='apConfirmedGmailSelect'?select:id==='apConfirmedGmailStatus'?output:null},
    imapStatusBadge:item=>item.imap_configured?'enabled':'disabled'
  });
  show();assert.equal(output.hidden,true);
  select.value='USER@gmail.com';show();assert.match(output.innerHTML,/enabled/);
  state.data.accounts[0].imap_configured=false;show();assert.match(output.innerHTML,/disabled/);
  state.data.accounts[0].archived_at=new Date().toISOString();show();assert.match(output.textContent,/لم يُدرج/);
  select.value='new@gmail.com';show();assert.match(output.textContent,/لم يُدرج/);
});

test('vault keeps only an open new-account draft on tab switch and masks every secret',async()=>{
  const html=await readFile(new URL('../ui/admin-dashboard.html',import.meta.url),'utf8');
  const vault=html.slice(html.indexOf('function renderVault()'),html.indexOf('function renderArchives()'));
  const code=vault.slice(vault.indexOf('function setEditorVisibility('),vault.indexOf('async function perform('));
  const fields=Object.fromEntries(['email','site','password','imap','secret','apple_email','apple_password'].map(k=>[k,{type:'text',value:k}]));
  let resets=0;
  const context={document:{hidden:true},current:null,dialog:{open:true},editor:{hidden:false,elements:fields},
    show:{setAttribute(k,v){this[k]=v}},setEditorKey(v){fields.secret.type=v?'text':'password'},clear(){resets++}};
  runInNewContext(code,context);
  context.onVaultVisibility();
  assert.equal(resets,0);
  for(const k of ['password','imap','secret','apple_password'])assert.equal(fields[k].type,'password');
  for(const [k,field] of Object.entries(fields))assert.equal(field.value,k);
  assert.equal(context.show['aria-pressed'],'false');
  context.document.hidden=false;
  context.onVaultVisibility();
  assert.equal(resets,0);
  context.document.hidden=true;
  context.current={id:'saved'};
  context.onVaultVisibility();
  assert.equal(resets,1);
  context.current=null;
  context.dialog.open=false;
  context.onVaultVisibility();
  assert.equal(resets,2);
  assert.ok(vault.includes("document.addEventListener('visibilitychange',onVaultVisibility)"));
  assert.ok(vault.includes("window.addEventListener('pagehide',clear)"));
});

test('vault accepts saved account numbers without treating numeric Base32 keys as accounts',async()=>{
  const html=await readFile(new URL('../ui/admin-dashboard.html',import.meta.url),'utf8');
  const code=html.slice(html.indexOf('function vaultDigits('),html.indexOf('const quickInput=quick.querySelector('));
  const calls=[];
  const ctx={generate:(box,get,row)=>get(),send:body=>calls.push({...body})};
  runInNewContext(code,ctx);
  for(const value of ['12','  #012 ','١٢','۱۲'])assert.equal(ctx.accountNumber(value),'12');
  for(const value of ['','12abc','2345672323456723','JBSWY3DPEHPK3PXP'])assert.equal(ctx.accountNumber(value),null);
  const box={};
  ctx.savedCode(box,{account_no:1,has_totp:false});
  assert.match(box.textContent,/2FA/);
  ctx.savedCode(box,{id:'a',account_no:2,has_totp:true});
  assert.deepEqual(calls,[{id:'a',action:'code'}]);
});

test('vault editor links directly to Google app passwords without submitting form data',async()=>{
  const html=await readFile(new URL('../ui/admin-dashboard.html',import.meta.url),'utf8');
  const form=html.split('<form id="avEditor"')[1].split('</form>')[0];
  const links=form.match(/<a [^>]*class="av-wide av-imap-link"[^>]*>/g)||[];
  assert.equal(links.length,1);
  assert.ok(form.indexOf('name="imap"')<form.indexOf(links[0]));
  assert.ok(form.indexOf(links[0])<form.indexOf('av-dialog-actions'));
  assert.match(links[0],/href="https:\/\/myaccount\.google\.com\/apppasswords"/);
  assert.match(links[0],/target="_blank"/);
  assert.match(links[0],/rel="noopener noreferrer"/);
});

test('inventory reset stays disabled for live and reserved seats until the last deadline',async()=>{
  const html=await readFile(new URL('../ui/admin-dashboard.html',import.meta.url),'utf8');
  const state=runInNewContext(html.slice(html.indexOf('const renewalWindow='),html.indexOf('function addSeatReset('))+';seatResetState');
  const now=Date.now();
  const seat=hours=>({orders:{expires_at:new Date(now-hours*3600000).toISOString(),payment_status:'paid'}});
  const locked=(...items)=>state({account_assignments:items},now).locked;
  assert.equal(locked(),true);
  assert.equal(locked(seat(55),seat(-1)),true);
  assert.equal(locked(seat(55),seat(47)),true);
  assert.equal(locked(seat(55),seat(48)),false);
  assert.equal(locked({...seat(55),reassigned_at:'done'}),true);
});
