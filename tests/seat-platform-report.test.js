import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {orderReport} from '../lib/proof-report.js';
import forge from 'node-forge';

function testCertificate(){
  const pair=forge.pki.rsa.generateKeyPair(2048);
  const cert=forge.pki.createCertificate();
  cert.publicKey=pair.publicKey;
  cert.serialNumber='01';
  cert.validity.notAfter=new Date(Date.now()+86400000);
  const attrs=[{name:'commonName',value:'TEST ONLY / PORTAL'}];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(pair.privateKey,forge.md.sha256.create());
  const p12=forge.pkcs12.toPkcs12Asn1(pair.privateKey,[cert],'example',{algorithm:'3des'});
  return forge.util.encode64(forge.asn1.toDer(p12).getBytes());
}

test('one signed seat keeps Linux and its linked Android notice, never a later notice or a different verdict',async t=>{
  for(const [key,val] of Object.entries({PROOF_P12_PASSWORD:'example',PROOF_P12_BASE64:testCertificate(),DEVICE_BINDING_SECRET:randomUUID()})){
    const was=process.env[key];
    t.after(()=>{if(was===undefined)delete process.env[key];else process.env[key]=was});
    process.env[key]=val;
  }
  const id=randomUUID(),account=randomUUID(),ref=randomUUID(),link=randomUUID();
  const stamp='2026-12-30T08:00:00.000Z',message='a'.repeat(64);
  const seat={order_id:id,email_account_id:account,profile_number:2,assigned_at:stamp,order_number:'TEST-42',customer_name:'Sample',
    session_ref:ref,proof_verdict:'CONFLICT',declared_device_category:'linux'};
  const intent={id:ref,order_id:id,account_id:account,session_intent_at:stamp,occurred_at:stamp,
    decision:'session_intent',linked_event_id:link,device_name:'Linux / Firefox',verdict:'CONFLICT'};
  const mail={id:link,linked_event_id:ref,email_account_id:account,suspected_order_id:id,
    provider_message_id:'proof:'+message,event_type:'login_confirmed'};
  const rows=[{entity_id:id,action:'login_confirmed',device:'Android',message_id:message,created_at:stamp},
    {entity_id:id,action:'login_confirmed',device:'Windows',message_id:'b'.repeat(64),created_at:stamp}];
  let audit,pdf;
  const db=async (path,opts)=>{
    if(path.startsWith('proof_seats?'))return Response.json([seat]);
    if(path.startsWith('device_access_events?'))return Response.json([intent]);
    if(path.startsWith('mail_security_events?'))return Response.json([mail]);
    if(path.startsWith('audit_logs?'))return Response.json(rows);
    if(path==='audit_logs'&&opts.method==='POST'){audit=JSON.parse(opts.body).metadata;return Response.json([])}
    throw Error('unexpected query');
  };
  const res={setHeader(){},status(n){this.code=n;return this},json(err){this.err=err},send(bytes){pdf=bytes}};
  await orderReport(db,id,res);
  assert.equal(res.code,200,JSON.stringify(res.err));
  assert.equal(audit.status,'CONFLICT');
  assert.equal(audit.viewer_os,'Linux');
  assert.equal(audit.notice_os,'Android');
  assert.equal(audit.platform_delta_noted,true);
  assert.equal(createHash('sha256').update(pdf).digest('hex'),audit.pdf_sha256);
  assert.match(pdf.toString('latin1'),/\/ByteRange\s*\[\s*0\s+\d+/);
  rows.shift();
  await orderReport(db,id,res);
  assert.equal(res.code,200);
  assert.equal(audit.notice_os,null);
  assert.equal(audit.platform_delta_noted,false);
  assert.equal(audit.status,'CONFLICT');
});

test('signed proof rejects a different order, mailbox, session, or ambiguous seat before any report is issued',async t=>{
  for(const key of ['PROOF_P12_PASSWORD','PROOF_P12_BASE64']){
    const saved=process.env[key];
    t.after(()=>{if(saved===undefined)delete process.env[key];else process.env[key]=saved});
    process.env[key]='unused';
  }
  const id=randomUUID(),account=randomUUID(),link=randomUUID(),ref=randomUUID();
  const seat={order_id:id,email_account_id:account,session_ref:ref,profile_number:2,assigned_at:'2026-12-30T06:00:00Z'};
  const intent={id:ref,decision:'session_intent',order_id:id,account_id:account,linked_event_id:link};
  const mail={id:link,suspected_order_id:id,email_account_id:account,linked_event_id:ref};
  for(const [seats,record,status] of [
    [[seat,{...seat,profile_number:3}],mail,404],
    [[seat],{...mail,suspected_order_id:randomUUID()},503],
    [[seat],{...mail,email_account_id:randomUUID()},503],
    [[seat],{...mail,linked_event_id:randomUUID()},503]
  ]){
    let beyondScope=false;
    const db=async path=>{
      if(path.startsWith('proof_seats?'))return Response.json(seats);
      if(path.startsWith('device_access_events?'))return Response.json([intent]);
      if(path.startsWith('mail_security_events?'))return Response.json([record]);
      beyondScope=true;
      return Response.json([]);
    };
    const response={setHeader(){},status(code){this.code=code;return this},json(){},send(){beyondScope=true}};
    await orderReport(db,id,response);
    assert.equal(response.code,status);
    assert.equal(beyondScope,false);
  }
});
