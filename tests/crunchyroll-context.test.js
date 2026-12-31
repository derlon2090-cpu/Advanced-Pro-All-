import test from 'node:test';
import assert from 'node:assert/strict';
import {currentViewingPlatform,displayOS,displayNoticePlace,mountDeviceContext,platformDetails,showNoticeSystems} from '../lib/crunchyroll-context.js';
import {platformFamily} from '../lib/browser-context.js';
import {observed} from '../lib/session-proof.js';
import {requestSessionDetails} from '../lib/session-log-api.js';
import {readDna} from '../lib/verify-device-api.js';

test('explicit Android hint reconciles desktop Linux in the picker, order details and session log',()=>{
  const userAgent='Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0.0.0 Safari/537.36';
  const req={headers:{'user-agent':userAgent,'sec-ch-ua-platform':'"Android"'}};
  assert.equal(currentViewingPlatform({userAgent,userAgentData:{platform:'Android'}}),'android');
  assert.equal(observed(req).observed_family,'android');
  assert.equal(platformFamily(userAgent,'"Android"'),'android');
  assert.match(requestSessionDetails(req).device_label,/Android/);
  assert.equal(readDna(req).detailed.os,'Android');
  assert.equal(currentViewingPlatform({userAgent:'Linux; Android 14; Mobile'}),'android');
  for(const [ua,category] of [['Linux; Android TV','tv'],['Linux; Tizen TV','tv'],['CrOS x86_64','chromeos'],['Windows NT','windows'],['iPhone','apple']]){
    assert.equal(currentViewingPlatform({userAgent:ua,userAgentData:{platform:'Android'}}),category);
    assert.equal(observed({headers:{...req.headers,'user-agent':ua}}).observed_family,category);
  }
});
test('touch, architecture, claimed labels, and malformed platform hints cannot turn a Linux PC into an Android app',()=>{
  const userAgent='Mozilla/5.0 (X11; Linux armv8l) Chrome/130';
  assert.equal(currentViewingPlatform({userAgent,maxTouchPoints:10,userAgentData:{mobile:true}}),'linux');
  for(const hint of [undefined,'Linux','Android TV','Android, Linux','"Android";extra']){
    const req={headers:{'user-agent':userAgent,'sec-ch-ua-platform':hint},body:{device_category:'android',device_hint:'Android'}};
    assert.equal(observed(req).observed_family,'linux');
    assert.equal(readDna(req).detailed.os,'Linux');
  }
});

test('platform label is derived locally without requiring an order or a permission prompt',()=>{
  for(const [userAgent,expected] of [
    ['Mozilla/5.0 (Linux; Android 15; Pixel 9) Chrome/130','Android'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X)','iOS'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64)','Windows'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)','macOS'],
    ['Mozilla/5.0 (Linux; Android TV 12)','Android TV'],
    ['Mozilla/5.0 (X11; CrOS x86_64)','ChromeOS'],
    ['','']
  ])assert.equal(displayOS({userAgent}),expected);
  assert.equal(displayOS({userAgent:'Macintosh',maxTouchPoints:5}),'iPadOS');
  assert.equal(displayOS({userAgentData:{platform:'Android'}}),'Android');
});
test('the provider location remains approximate and separate from network location',()=>{
  assert.equal(displayNoticePlace('Near Khamis Mushait, SA'),'بالقرب من خميس مشيط، السعودية');
  assert.equal(displayNoticePlace('Khamis Mushait, SA'),'خميس مشيط، السعودية');
  assert.equal(displayNoticePlace('Near Riyadh, SA'),'بالقرب من Riyadh، السعودية');
  assert.equal(displayNoticePlace('خميس مشيط، السعودية'),'خميس مشيط، السعودية');
  assert.equal(displayNoticePlace('Near Khamis Mushait, XX'),'Near Khamis Mushait, XX');
  for(const bad of ['<img>',null,'a\u202eb','a'.repeat(200)])assert.equal(displayNoticePlace(bad),'');
});
test('current platform renders synchronously and a missing network lookup does not block the portal', async()=>{
  const el=Object.fromEntries(['entryContext','entryOs','entryCountry','detailOs'].map(id=>[id,{hidden:true,dataset:{}}]));
  const doc={getElementById:id=>el[id]};
  let resolve;
  const network=new Promise(r=>{resolve=r});
  mountDeviceContext(doc,{userAgent:'Android'},()=>network);
  assert.equal(el.entryContext.hidden,false);
  assert.equal(el.entryOs.textContent,'Android');assert.equal(el.detailOs.textContent,'Android');
  assert.equal(el.entryCountry.hidden,true);
  resolve('SA');await new Promise(setImmediate);
  assert.match(el.entryCountry.textContent,/السعودية/);
  mountDeviceContext(doc,{userAgent:'iPhone'},async()=>{throw Error('offline')});
  await new Promise(setImmediate);
  assert.equal(el.entryCountry.hidden,true);
  assert.equal(el.entryOs.textContent,'iOS');
});

test('Linux stays the viewer when a Crunchyroll notice names Android; a subsequent state clears the badge',()=>{
  const nav={userAgent:'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:136.0) Firefox/136.0'};
  const el=new Map();
  const box={querySelector:key=>{if(!el.has(key))el.set(key,{});return el.get(key)}};
  const field=name=>box.querySelector('[data-'+name+']');
  const notice=Object.freeze({reported_device_os:'Android 15',reported_location:'Near Khamis Mushait, SA'});
  showNoticeSystems(box,nav,notice);
  assert.equal(field('local-system').textContent,'Linux');
  assert.equal(field('notice-system').textContent,'Android · بالقرب من خميس مشيط، السعودية');
  assert.equal(field('system-badge').hidden,false);
  assert.equal(field('system-source').textContent,'إشعار كرانشي');
  showNoticeSystems(box,nav,{reported_device_os:'Linux'});
  assert.equal(field('system-badge').hidden,true);
  assert.equal(field('notice-system').textContent,'Linux');
  showNoticeSystems(box,nav,null);
  assert.equal(box.hidden,true);
  assert.equal(field('notice-system').textContent,'');
  assert.equal(field('local-system').textContent,'');
});
test('a mobile Linux UA with Android stays Android; missing notice OS does not imply a difference',()=>{
  assert.equal(displayOS({userAgent:'Mozilla/5.0 (X11; Fedora; x86_64)'}),'Linux');
  assert.equal(displayOS({platform:'Linux x86_64'}),'Linux');
  assert.equal(displayOS({userAgent:'Mozilla/5.0 (Linux; Android 14; Pixel 8)',platform:'Linux armv8l'}),'Android');
  assert.deepEqual(platformDetails('Linux / Chrome','Android'),{viewer_os:'Linux',notice_os:'Android',platform_delta_noted:true});
  assert.deepEqual(platformDetails('Linux / Chrome','<img>'),{viewer_os:'Linux',notice_os:null,platform_delta_noted:false});
  assert.equal(platformDetails('iOS / Safari','iOS 18').platform_delta_noted,false);
});

test('an explicit Android platform corrects a generic Linux desktop UA in display labels only',()=>{
  const userAgent='Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0';
  const nav=Object.freeze({userAgent,userAgentData:Object.freeze({platform:'Android'})});
  assert.equal(displayOS(nav),'Android');
  assert.equal(displayOS({userAgent,platform:'Android'}),'Android');
  assert.equal(displayOS({userAgent,userAgentData:{platform:'Linux'},maxTouchPoints:10}),'Linux');
  assert.equal(displayOS({userAgent,userAgentData:{platform:'Linux',mobile:true},platform:'Linux armv8l'}),'Linux');
  assert.equal(displayOS({userAgent:'Linux; Android TV 15',userAgentData:nav.userAgentData}),'Android TV');
  assert.equal(displayOS({userAgent:'Windows NT 10.0',userAgentData:nav.userAgentData}),'Windows');
  assert.equal(displayOS({userAgent:'X11; CrOS x86_64',userAgentData:nav.userAgentData}),'ChromeOS');
  assert.equal(displayOS({userAgent:'Linux; Android 14',userAgentData:{platform:'Linux'}}),'Android');
  const fields=new Map();
  const box={querySelector:name=>{if(!fields.has(name))fields.set(name,{});return fields.get(name)}};
  const get=name=>box.querySelector('[data-'+name+']');
  const notice=Object.freeze({reported_device_os:'Android 14',status:'confirmation_conflict'});
  showNoticeSystems(box,nav,notice);
  assert.equal(get('local-system').textContent,'Android');
  assert.equal(get('system-badge').hidden,true);
  assert.match(get('system-context').textContent,/Android/);
  assert.equal(notice.status,'confirmation_conflict');
  showNoticeSystems(box,{userAgent},notice);
  assert.equal(get('local-system').textContent,'Linux');
  assert.equal(get('system-badge').hidden,false);
  assert.match(get('system-context').textContent,/سطح المكتب/);
  showNoticeSystems(box,{userAgent},{reported_device_os:'Linux'});
  assert.equal(get('system-context').hidden,true);
  assert.equal(get('system-context').textContent,'');
  assert.equal(get('system-badge').hidden,true);
  showNoticeSystems(box,nav,null);
  assert.equal(get('system-context').textContent,'');
  assert.equal(box.hidden,true);
});
