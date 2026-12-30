import test from 'node:test';
import assert from 'node:assert/strict';
import PostalMime from 'postal-mime';
import { postMail } from '../cloudflare/mail-transport.js';
import { createServer } from 'node:http';

test('mail transport never follows redirects or logs private response text',async t=>{
  let forwarded=0;
  const server=createServer((req,res)=>{
    if (req.url==='/other') forwarded++;
    res.writeHead(Number(req.url.slice(1))||200,{Location:'/other'});
    res.end('private response');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const logs=[];
  for(const level of ['info','error']) t.mock.method(console,level,(...args)=>logs.push(args));
  const send=status=>postMail('http://127.0.0.1:'+server.address().port+'/'+status,{method:'POST',body:'private test'});
  for(const status of [307,308]) await assert.rejects(send(status),/redirect_blocked/);
  await assert.rejects(send(503),/failed 503/);
  await send(202);
  assert.equal(forwarded,0);
  assert.deepEqual(logs.map(entry=>entry[1].webhook_http_status),[307,308,503,202]);
  assert.doesNotMatch(JSON.stringify(logs),/private/);
});
import { classifyOtpMail, trustedSender } from '../lib/otp-mail.js';
import { inboundCandidates, canonicalMailbox } from '../lib/inbound-verification.js';
import { resolveAccount, inboundDiagnostic } from '../api/webhooks/email.js';

test('sign-in subject requires an explicit, unambiguous client and location', () => {
  const subject='Your Crunchyroll Sign-in Code: 775031';
  assert.equal(trustedSender('hello@mail.crunchyroll.com','hello@mail.crunchyroll.com',''),true);
  const pair='Near Riyadh, SA\r\nAndroid';
  for(const mail of [
    {text:pair}, {text:'\u200fبالقرب من Riyadh, SA\n\nAndroid'},
    {text:'Approximate Location: Riyadh, SA\nPlatform: Android'}, {text:'Location:\n'+pair},
    {html:'<table><tr><td>Near&nbsp;Riyadh, SA</td></tr><tr><td>Android</td></tr></table>'},
    {text:pair,html:'<p>Near Riyadh, SA</p><div>Android</div>'}
  ]) assert.deepEqual(classifyOtpMail({subject,...mail}),{
    kind:'login_otp',otp_code:'775031',reported_device_os:'Android',reported_location:'Riyadh, SA'
  });
  for(const text of ['','Near Riyadh, SA','Android','Near Riyadh, SA\nVisit https://example.org/android',
    'Near Riyadh, SA\nYour code is 775031','Near Riyadh, SA\nDownload the app for Android',pair+'\nNear Paris, FR\niOS']) {
    assert.deepEqual(classifyOtpMail({subject,text}),{
      kind:'ignored_other',drop_reason:'device_or_location_missing',code_parsed:true
    });
  }
  assert.equal(classifyOtpMail({subject,text:'Device: Android'}).missing_field,'location_missing');
  assert.equal(classifyOtpMail({subject,text:'Location: Riyadh, SA'}).missing_field,'device_missing');
  assert.equal(classifyOtpMail({subject,text:pair+'\n123456'}).drop_reason,'otp_code_conflict');
  assert.equal(classifyOtpMail({subject,text:pair+'\nReset your password'}).kind,'forbidden_account_action');
});

test('promotion style multipart OTP decodes quoted printable and base64 HTML', async () => {
  for (const encoding of ['quoted-printable','base64']) {
    const html='<style>.x{color:#842195}</style><script>2026</script><table><tr><td>Device:</td><td>iPhone</td></tr><tr><td>Location:</td><td>Riyadh, Saudi Arabia</td></tr><tr><td>Verification code:</td><td><strong>842 195</strong>&nbsp;&amp;&#39;</td></tr></table>';
    const content=encoding==='base64' ? Buffer.from(html).toString('base64') : html.replace(/=/g,'=3D');
    const raw=`From: Crunchyroll <hello@e.crunchyroll.com>\r\nSubject: Your Crunchyroll login code\r\nMIME-Version: 1.0\r\nContent-Type: multipart/alternative; boundary="part"\r\n\r\n--part\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHello\r\n--part\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: ${encoding}\r\n\r\n${content}\r\n--part--`;
    const mail=await PostalMime.parse(raw);
    const result=classifyOtpMail(mail);
    assert.equal(result.kind,'login_otp');
    assert.equal(result.otp_code,'842195');
    assert.equal(result.reported_device_os,'iPhone');
    assert.doesNotMatch(result.reported_location,/2026|842195/);
  }
});

test('forwarded Gmail address resolves to parent despite alias, case and dots', async () => {
  assert.equal(trustedSender('forwarder@gmail.com','hello@e.crunchyroll.com',null,true),true);
  assert.equal(trustedSender('forwarder@gmail.com','hello@e.crunchyroll.com',
    'mx; spf=fail; dkim=pass header.d=e.crunchyroll.com',true),true);
  const candidates=inboundCandidates({xOriginalTo:'Parent.Name+promo@Gmail.com',deliveredTo:'inbound@advpro.app',to:'inbound@advpro.app'});
  assert.deepEqual(candidates,['parent.name+promo@gmail.com']);
  assert.equal(canonicalMailbox(candidates[0]),canonicalMailbox('ParentName@GoogleMail.com'));
  const previous=globalThis.fetch;
  globalThis.fetch=async()=>({ok:true,json:async()=>[{id:'parent',mailbox_alias:'ParentName@GoogleMail.com'}]});
  try {
    process.env.SUPABASE_URL='https://example.supabase.co';process.env.SUPABASE_SERVICE_ROLE_KEY='test';
    assert.equal((await resolveAccount(candidates)).id,'parent');
  } finally { globalThis.fetch=previous;delete process.env.SUPABASE_URL;delete process.env.SUPABASE_SERVICE_ROLE_KEY; }
});

test('diagnostics record account and window drop reasons without an OTP', async () => {
  const saved=[];
  const query=async(path,options)=>{saved.push(JSON.parse(options.body));return {ok:true};};
  const base={from:'hello@e.crunchyroll.com',recipient:'parent@gmail.com',classification:'login_otp',query};
  assert.equal((await inboundDiagnostic({...base,account:null})).drop_reason,'account_not_found');
  assert.equal((await inboundDiagnostic({...base,account:{id:'parent'},dropReason:'no_active_window'})).drop_reason,'no_active_window');
  assert.ok(saved.every(row=>!Object.hasOwn(row,'otp_code')));
});

test('audit failures report only the HTTP status or network failure', async t => {
  const logged=[];
  t.mock.method(console,'error',(...args)=>logged.push(args));
  for (const query of [async()=>new Response('private body',{status:403}),async()=>{throw Error('private network details')}]) {
    assert.equal(await inboundDiagnostic({from:'private@example.test',query}),null);
  }
  assert.deepEqual(logged,[
    ['inbound_diagnostics_write_failed',{status:403}],
    ['inbound_diagnostics_write_failed',{status:'network'}],
  ]);
});

test('only six decimal digits are accepted as a login OTP', () => {
  const base={subject:'Your Crunchyroll login code',text:'Device: iPhone\nLocation: Riyadh, Saudi Arabia\nVerification code: '};
  for (const value of ['ABC123','2026','84219578']) assert.notEqual(classifyOtpMail({...base,text:base.text+value}).kind,'login_otp');
  assert.equal(classifyOtpMail({...base,text:base.text+'842195'}).otp_code,'842195');
});
