import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';

const operations=await readFile(new URL('../api/admin/operations.js',import.meta.url),'utf8');
const branch=operations.split("action === 'save_settings') {")[1].split("} else if (action === 'save_imap_settings'")[0];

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
