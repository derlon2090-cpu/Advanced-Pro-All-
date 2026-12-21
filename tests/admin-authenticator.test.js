import test from 'node:test';
import assert from 'node:assert/strict';
import { authenticator } from '../lib/admin-authenticator.js';

test('private authenticator saves encrypted values and discloses only the requested field',async t=>{
  const old=process.env.CREDENTIALS_ENCRYPTION_KEY;
  process.env.CREDENTIALS_ENCRYPTION_KEY='fixture-local-only';
  t.after(()=>{if(old===undefined)delete process.env.CREDENTIALS_ENCRYPTION_KEY;else process.env.CREDENTIALS_ENCRYPTION_KEY=old});
  const id='00000000-1111-2222-3333-444444444444';
  let row,query;
  const db=async(path,options={})=>{
    query=path;
    if(options.body)row={...row,...JSON.parse(options.body)};
    return Response.json([row]);
  };
  let status;
  const res={setHeader(k,v){assert.match(v,/no-store/)},status(s){status=s;return this},json(v){return v}};
  const send=body=>authenticator({body,method:body?'POST':'GET'},res,db,'test@example.org');
  const record={action:'save',site:'demo',account:'test',secret:'JBSWY3DPEHPK3PXP',imap:'example-password'};
  assert.ok((await send(record)).ok);
  assert.equal(row.owner_email,'test@example.org');
  assert.ok(!JSON.stringify(row).includes(record.imap)&&!JSON.stringify(row).includes(record.secret));
  await send();
  assert.match(query,/owner_email=eq.test%40example.org/);
  assert.doesNotMatch(query,/_enc/);
  await send({...record,id,secret:'',imap:''});
  const code=await send({action:'code',id});
  assert.match(code.code,/^\d{6}$/);
  assert.equal(code.imap,undefined);
  assert.deepEqual(await send({action:'reveal',id}),{imap:record.imap});
  await send({action:'reveal',id:'*'});
  assert.equal(status,400);
  await send({...record,secret:'bad!'});
  assert.equal(status,400);
});
