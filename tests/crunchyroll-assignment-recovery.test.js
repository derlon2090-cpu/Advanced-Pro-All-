import test from 'node:test';
import assert from 'node:assert/strict';
import { encryptPassword } from '../lib/account-credentials.js';
import { recoverActiveCrunchyrollAssignment } from '../lib/crunchyroll-assignment-recovery.js';

test('an active paid Crunchyroll order claims a credential-ready parent through the atomic lifecycle action', async t => {
  const previous=process.env.CREDENTIALS_ENCRYPTION_KEY;
  process.env.CREDENTIALS_ENCRYPTION_KEY='test-recovery-key';
  t.after(()=>previous===undefined ? delete process.env.CREDENTIALS_ENCRYPTION_KEY : process.env.CREDENTIALS_ENCRYPTION_KEY=previous);
  const order={ id:'00000000-0000-4000-8000-000000000001',store_id:'00000000-0000-4000-8000-000000000002',
    order_number:'000',requested_account_mode:'shared',payment_status:'paid',status:'active',
    expires_at:new Date(Date.now()+25*86400000).toISOString() };
  const calls=[];
  const db=async (path,options={})=>{
    calls.push({path,options});
    if(path.startsWith('email_accounts?')) return {ok:true,json:async()=>[
      {id:'incomplete',account_mode:'shared',is_active:true,encrypted_connection:{},subscription_expires_at:new Date(Date.now()+40*86400000).toISOString()},
      {id:'ready',account_mode:'shared',is_active:true,mailbox_alias:'parent@example.test',crunchyroll_profiles:[1,2,3,4],subscription_expires_at:new Date(Date.now()+40*86400000).toISOString()},
    ]};
    return {ok:true,json:async()=>({code:'OK',account_id:'ready'})};
  };
  assert.deepEqual(await recoverActiveCrunchyrollAssignment(db,order),{assigned:true,accountId:'ready'});
  assert.equal(calls.length,2);
  assert.match(calls[0].path,/store_id=eq\./);
  const body=JSON.parse(calls[1].options.body);
  assert.equal(body.p_action,'reassign_account');
  assert.equal(body.p_order_id,order.id);
  assert.equal(body.p_account_id,'ready');
  assert.ok(!calls[1].options.body.includes('secret'));
});

test('unpaid and expired orders never enter automatic recovery', async () => {
  let calls=0;
  const db=async()=>{calls++;return {ok:true,json:async()=>[]}};
  const base={id:'id',store_id:'store',order_number:'000',requested_account_mode:'shared',status:'active',expires_at:new Date(Date.now()+86400000).toISOString()};
  assert.equal((await recoverActiveCrunchyrollAssignment(db,{...base,payment_status:'pending'})).assigned,false);
  assert.equal((await recoverActiveCrunchyrollAssignment(db,{...base,payment_status:'paid',expires_at:new Date(Date.now()-86400000).toISOString()})).assigned,false);
  assert.equal(calls,0);
});

test('recovery reports a stock mismatch without claiming an unsuitable account', async () => {
  const order={id:'id',store_id:'store',order_number:'000',requested_account_mode:'shared',
    payment_status:'paid',status:'active',expires_at:new Date(Date.now()+30*86400000).toISOString()};
  let calls=0;
  const db=async()=>{calls++;return {ok:true,json:async()=>[{
    id:'private-account',account_mode:'private',is_active:true,
    subscription_expires_at:new Date(Date.now()+60*86400000).toISOString(),
  }]}};
  assert.deepEqual(await recoverActiveCrunchyrollAssignment(db,order),{assigned:false,reason:'mode_mismatch'});
  assert.equal(calls,1);
});

test('recovery uses a healthy renewable parent even when its recorded term passed', async t => {
  const previous=process.env.CREDENTIALS_ENCRYPTION_KEY;
  process.env.CREDENTIALS_ENCRYPTION_KEY='test-recovery-key';
  t.after(()=>previous===undefined ? delete process.env.CREDENTIALS_ENCRYPTION_KEY : process.env.CREDENTIALS_ENCRYPTION_KEY=previous);
  const order={id:'id',store_id:'store',order_number:'000',requested_account_mode:'shared',
    payment_status:'paid',status:'active',expires_at:new Date(Date.now()+30*86400000).toISOString()};
  const calls=[];
  const db=async (path,options={})=>{
    calls.push({path,options});
    if(path.startsWith('email_accounts?')) return {ok:true,json:async()=>[{
      id:'renewable',account_mode:'shared',is_active:true,operational_status:'available',
      mailbox_alias:'parent@example.test',crunchyroll_profiles:[1,2,3,4],
      subscription_expires_at:new Date(Date.now()-10*86400000).toISOString(),
    }]};
    return {ok:true,json:async()=>({code:'OK',account_id:'renewable'})};
  };
  assert.deepEqual(await recoverActiveCrunchyrollAssignment(db,order),{assigned:true,accountId:'renewable'});
  assert.equal(calls.length,2);
});
