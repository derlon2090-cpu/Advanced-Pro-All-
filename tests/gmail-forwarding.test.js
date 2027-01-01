import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import {confirmForwarding,publicConfirmations} from '../lib/gmail-forwarding.js';
import {googleConfirmationSuccess,attemptGoogleForwardingConfirmation} from '../lib/inbound-verification.js';

const message={id:'msg',source_gmail:'source@gmail.com',target_account_email:'inbound@advpro.app',
  message_type:'forwarding_confirmation',auto_confirm_status:'manual_required',auto_confirm_http_status:200};
function setup(row=message) {
  const records=[],patches=[];
  async function db(path,options={}) {
    if (path.startsWith('gmail_forwarding_confirmations?')) {
      if(options.method==='POST') {
        records.push(JSON.parse(options.body));
        return new Response(null,{status:201});
      }
      return Response.json(records);
    }
    assert.match(path,/id=eq.msg&message_type=eq.forwarding_confirmation/);
    if(options.method==='PATCH') {
      patches.push(JSON.parse(options.body));
      return Response.json([{id:row.id}]);
    }
    return Response.json([row]);
  }
  return {db,patches,records};
}

test('HTTP 200 consent page does not confirm forwarding or mark a mailbox as inactive',async t=>{
  t.mock.method(globalThis,'fetch',async()=>new Response('<head><title>Confirmation Success</title></head><p>Confirm forwarding?</p>'));
  const r=await attemptGoogleForwardingConfirmation('https://mail-settings.google.com/mail/vf-test');
  assert.deepEqual(r,{status:'manual_required',httpStatus:200});
  const {db,patches,records}=setup();
  assert.equal((await confirmForwarding(db,'msg',{verify:async()=>r})).body.ok,false);
  assert.equal(records.length,0);
  assert.equal(patches[0].confirmed_at,undefined);
});

test('explicit success in English or Arabic, including already confirmed links',()=>{
  for(const text of ['Forwarding has already been confirmed','Confirmation Success!','You have confirmed that one may forward mail to two',
    'You may now forward mail from one to two','تم تأكيد إعادة توجيه الرسائل','تم تأكيد عنوان إعادة التوجيه']){
    assert.equal(googleConfirmationSuccess(text),true,text);
  }
  for(const text of ['Forwarding confirmation','Not confirmed','لم يتم تأكيد إعادة التوجيه','<script>Confirmation successful</script>','تم تأكيد تسجيل الدخول','Link has expired']){
    assert.equal(googleConfirmationSuccess(text),false,text);
  }
});

test('manual confirmation uses the stored Gmail source without an inventory account or updating shared inbound messages',async()=>{
  const {db,records,patches}=setup();
  const r=await confirmForwarding(db,'msg',{manual:true,admin:'operator',email:'unrelated@gmail.com'});
  assert.equal(r.body.manual,true);
  assert.deepEqual(records,[{email:'source@gmail.com',confirmed_by:'operator'}]);
  assert.equal(patches.length,0);
  const retried=await confirmForwarding(db,'msg',{verify:async()=>assert.fail('must not replay')});
  assert.equal(retried.body.ok,true);
  assert.equal(retried.body.manual,true);
  assert.equal(records.length,1);
  assert.equal(patches.length,0);
  assert.equal(publicConfirmations({ok:true,items:records})[0].confirmed_by,undefined);
});

test('missing source, absent operator, wrong message type and write failures never return success',async()=>{
  const options={manual:true,admin:'operator'};
  for(const row of [{...message,source_gmail:null},{...message,message_type:'verification_code'}]){
    const {db,records}=setup(row);
    assert.ok((await confirmForwarding(db,'msg',options)).code>=400);
    assert.equal(records.length,0);
  }
  const {db}=setup();
  assert.equal((await confirmForwarding(db,'msg',{manual:true})).code,403);
  const failed=(path,o)=>o?.method==='POST'?new Response(null,{status:503}):db(path,o);
  assert.equal((await confirmForwarding(failed,'msg',options)).code,502);
});

test('prior Google result and fresh verified success are both respected',async()=>{
  const old=setup({...message,confirmed_at:'2026-12-29T09:00:00Z'});
  assert.equal((await confirmForwarding(old.db,'msg')).body.manual,false);
  assert.deepEqual(old.patches,[]);
  const fresh=setup();
  assert.equal((await confirmForwarding(fresh.db,'msg',{verify:async()=>({status:'confirmed',httpStatus:200})})).body.ok,true);
  assert.ok(fresh.patches[0].confirmed_at);
});

const ui=await readFile(new URL('../ui/admin-dashboard.html',import.meta.url),'utf8');
const part=(start,end)=>ui.slice(ui.indexOf(start),ui.indexOf(end,ui.indexOf(start)));
test('Gmail rows outside inventory support manual save, survive message cleanup and hide repeat actions',()=>{
  new Function(ui.split('<script>')[1].split('</script>')[0]);
  const state={data:{accounts:[],inboundVerificationMessages:[{...message,confirmationUrl:'test'}]}};
  const host={};
  const context={state,document:{getElementById:()=>host},esc:String,radarRelativeTime:()=>''};
  const render=runInNewContext(part('function radarEmailLabel(','function radarDurationValue(')+
    part('function renderRadarRows(','function enhanceInventoryPlans(')+';()=>renderRadarRows(radarAccounts())',context);
  render();
  assert.match(host.innerHTML,/data-record-confirmation="source@gmail.com"/);
  state.data.inboundVerificationConfirmations=[{email:message.source_gmail,manual:true}];
  render();
  assert.match(host.innerHTML,/تأكيد يدوي محفوظ/);
  assert.doesNotMatch(host.innerHTML,/data-radar-confirm|data-record-confirmation/);
  state.data.inboundVerificationMessages=[];
  render();
  assert.match(host.innerHTML,/تأكيد يدوي محفوظ/);
});

test('manual save requires explicit acknowledgement and targets only the displayed message',async()=>{
  const controls={apGmailVerified:{focus(){}},apSaveGmailVerified:{disabled:true,isConnected:true},apGmailVerifiedResult:{},apCancelGmailVerified:{}};
  const sent=[];
  const show=runInNewContext(part('function showForwardingCheck(','function bindRadar(')+';showForwardingCheck',{
    document:{getElementById:key=>controls[key]},openModal(){},closeModal(){},esc:String,toast(){},
    refreshRadar(){},api:async(url,o)=>{sent.push([url,JSON.parse(o.body)]);return {ok:true,manual:true}},
  });
  show({email:message.source_gmail,confirmationMessage:message},true);
  await controls.apSaveGmailVerified.onclick();
  assert.equal(sent.length,0);
  controls.apGmailVerified.checked=true;
  controls.apGmailVerified.onchange();
  await controls.apSaveGmailVerified.onclick();
  assert.deepEqual(sent,[['/api/admin/inbound-emails/msg/confirm',{confirmedManually:true}]]);
});
