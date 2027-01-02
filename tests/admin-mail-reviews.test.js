import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
const html=await readFile(new URL('../ui/admin-dashboard.html',import.meta.url),'utf8');
const script=html.split('<script>')[1].split('</script>')[0];
const extract=(start,end)=>script.slice(script.indexOf(start),script.indexOf(end,script.indexOf(start)));
const mail=extract('function forwardingDestination()', 'function renderMailSettings(');

function fixture(writeText) {
  const status={},messages=[],input={select(){this.selected=true},focus(){this.focused=true}};
  const button={querySelector:()=>status,classList:{toggle(){},remove(){}}};
  const context={
    icon:()=>'',navigator:{clipboard:{writeText}},toast:(...args)=>messages.push(args),
    setTimeout(){},clearTimeout(){},document:{getElementById:id=>id==='apInboundAddress'?input:button},
  };
  const markup=runInNewContext(mail+';bindForwardingDestination();forwardingDestination()',context);
  input.value=markup.match(/id="apInboundAddress" value="([^"]+)"/)[1];
  return {input,button,status,messages};
}

test('Gmail card copies only the forwarding destination and reports success',async()=>{
  new Function(script);
  assert.match(script,/forwardingDestination\(\)\+'<div class="ap-cards">/);
  const clipboard=[];
  const {button,status,messages}=fixture(async value=>clipboard.push(value));
  await button.onclick();
  assert.deepEqual(clipboard,['inbound@advpro.app']);
  assert.equal(messages[0][1],false);
  assert.match(status.textContent,/تم النسخ/);
});

test('when clipboard access fails the destination remains selected for manual copy',async()=>{
  const {button,status,input,messages}=fixture(async()=>{throw Error('denied')});
  await button.onclick();
  assert.equal(input.focused,true);
  assert.equal(input.selected,true);
  assert.equal(messages[0][1],true);
  assert.doesNotMatch(status.textContent,/تم النسخ/);
});

test('a review warning and later recovery notify once each without a toast on every poll',()=>{
  const messages=[];
  const notify=runInNewContext(extract('function notifyReviewUpdates(', 'async function refreshNotificationCenter(')+';notifyReviewUpdates',{toast:(...args)=>messages.push(args)});
  const warning={id:3,source:'salla_review',severity:'warning',title:'تقييم سلة #3',message:'تعذر إلغاء النشر'};
  const done={...warning,severity:'success',message:'تم إلغاء النشر'};
  notify([warning],[]);
  notify([warning],[warning]);
  notify([done],[warning]);
  notify([done],[done]);
  notify([{...done,is_read:true},{...done,id:4,severity:'info'}],[]);
  assert.deepEqual(messages.map(m=>m[1]),[true,false]);
  assert.match(messages[1][0],/تم إلغاء النشر/);
});

test('review alerts open the exact item before and after dashboard sync without duplicating the row',()=>{
  const source=extract('function sallaReviewActivity()', 'function renderReviews(');
  const alert={id:16,source:'salla_review',title:'Review #16',message:'retry',updated_at:'2026-12-29T06:10:00Z'};
  const feed=[{...alert,id:17,title:'Review #17'}];
  const state={data:{sallaReviewActivity:feed},selectedSallaAlert:alert};
  const render=runInNewContext(source+';sallaReviewActivity',{state,esc:String});
  const before=render();
  assert.match(before,/<details open>/);
  assert.match(before,/id="apSelectedReview" tabindex="-1"><b>Review #16/);
  assert.equal(feed.length,1);
  feed.push({...alert,message:'done',updated_at:'2026-12-29T06:11:00Z'});
  const after=render();
  assert.equal(after.match(/Review #16/g).length,1);
  const selected=after.split('id="apSelectedReview"')[1].split('</div>')[0];
  assert.match(selected,/done/);
  assert.doesNotMatch(selected,/retry/);
  assert.match(after,/Review #17.*retry/);
  state.selectedSallaAlert=null;
  assert.doesNotMatch(render(),/apSelectedReview/);
});

test('Salla scan shows overdue, fresh and failed checks with the four-star policy',()=>{
  const source=extract('function sallaReviewActivity()', 'function renderReviews(');
  const status={source:'salla_review_status',severity:'success',updated_at:'2026-12-30T06:00:00Z'};
  const state={data:{sallaReviewActivity:[status]}};
  const render=runInNewContext(source+';sallaReviewActivity',{state,esc:String});
  assert.match(render(),/الفحص متأخر/);
  assert.match(render(),/٤ نجوم تلقائيًا/);
  status.updated_at=new Date().toISOString();
  assert.match(render(),/ap-badge good/);
  status.severity='warning';
  status.message='retry';
  assert.match(render(),/آخر محاولة/);
  assert.match(render(),/role="alert">retry/);
});
