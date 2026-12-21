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
