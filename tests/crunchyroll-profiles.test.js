import { runInNewContext } from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { createCrunchyrollProfiles, profileForAssignment } from '../lib/crunchyroll-seat.js';
import { decryptPassword } from '../lib/account-credentials.js';

test('customer receives only the encrypted numbered profile assigned to the order', () => {
  const previous = process.env.CREDENTIALS_ENCRYPTION_KEY;
  process.env.CREDENTIALS_ENCRYPTION_KEY = 'test-profile-key';
  try {
    const account = { crunchyroll_profiles:createCrunchyrollProfiles() };
    assert.deepEqual(account.crunchyroll_profiles.map(profile=>profile.name), ['1 P','2 P','3 P','4 P']);
    const pins = account.crunchyroll_profiles.map(profile => decryptPassword(profile.pin));
    assert.equal(new Set(pins).size, 4);
    assert.ok(pins.every(pin => /^\d{4}$/.test(pin)));
    for (const [index,pin] of pins.entries()) {
      const number = index + 1;
      assert.deepEqual(profileForAssignment({profile_number:number},account),{name:number+' P',pin});
    }
    const wrong = structuredClone(account);
    wrong.crunchyroll_profiles[0].name='5 P';
    assert.equal(profileForAssignment({profile_number:1},wrong), null);
    wrong.crunchyroll_profiles[0].name='2 P';
    assert.equal(profileForAssignment({profile_number:1},wrong), null);
    assert.equal(profileForAssignment({profile_number:null}, account), null);
    assert.equal(profileForAssignment({profile_number:5}, account), null);
    assert.equal(profileForAssignment({profile_number:3}, {crunchyroll_profiles:[...account.crunchyroll_profiles.slice(0,2),{name:'3',pin:'9827'}]}), null);
    assert.deepEqual(profileForAssignment({profile_number:3}, {crunchyroll_profiles:[
      {name:'1',pin:'1723'}, {name:'2',pin:'4321'}, {name:'3',pin:'9827'}, {name:'4',pin:'3957'},
    ]}), {name:'3 P',pin:'9827'});
  } finally {
    if (previous === undefined) delete process.env.CREDENTIALS_ENCRYPTION_KEY;
    else process.env.CREDENTIALS_ENCRYPTION_KEY = previous;
  }
});

test('Crunchyroll seats retain distinct profiles and reuse released numbers', async () => {
  const pg = new PGlite();
  try {
    await pg.exec(`
      create table email_accounts(id uuid primary key, service_type text not null);
      create table orders(id uuid primary key, status text not null, expires_at timestamptz);
      create table account_assignments(id uuid primary key, order_id uuid not null references orders(id),
        email_account_id uuid not null references email_accounts(id), assigned_at timestamptz not null default now(),
        released_at timestamptz);
      insert into email_accounts values ('00000000-0000-0000-0000-000000000001','crunchyroll');
      insert into orders values
        ('00000000-0000-0000-0000-000000000011','active',now()+interval '30 days'),
        ('00000000-0000-0000-0000-000000000012','active',now()+interval '30 days'),
        ('00000000-0000-0000-0000-000000000013','active',now()+interval '30 days');
      insert into account_assignments(id,order_id,email_account_id) values
        ('00000000-0000-0000-0000-000000000021','00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000001');
    `);
    await pg.exec(await readFile(new URL('../supabase/migrations/20261203000000_crunchyroll_profiles.sql', import.meta.url), 'utf8'));
    const profiles = await pg.query('select crunchyroll_profiles from email_accounts');
    assert.deepEqual(profiles.rows[0].crunchyroll_profiles, [
      {name:'1',pin:'1723'}, {name:'2',pin:'4321'}, {name:'3',pin:'9827'}, {name:'4',pin:'3957'},
    ]);
    await pg.exec(`insert into account_assignments(id,order_id,email_account_id) values
      ('00000000-0000-0000-0000-000000000022','00000000-0000-0000-0000-000000000012','00000000-0000-0000-0000-000000000001')`);
    let seats = await pg.query('select order_id,profile_number from account_assignments order by order_id');
    assert.deepEqual(seats.rows.map(row=>row.profile_number), [1,2]);
    await pg.exec("update account_assignments set released_at=now() where order_id='00000000-0000-0000-0000-000000000011'");
    await pg.exec(`insert into account_assignments(id,order_id,email_account_id) values
      ('00000000-0000-0000-0000-000000000023','00000000-0000-0000-0000-000000000013','00000000-0000-0000-0000-000000000001')`);
    seats = await pg.query("select profile_number from account_assignments where order_id='00000000-0000-0000-0000-000000000013'");
    assert.equal(seats.rows[0].profile_number, 1);
    await pg.exec("update account_assignments set released_at=null where order_id='00000000-0000-0000-0000-000000000011'");
    seats = await pg.query("select profile_number from account_assignments where order_id='00000000-0000-0000-0000-000000000011'");
    assert.equal(seats.rows[0].profile_number, 3);
  } finally { await pg.close(); }
});

test('Gmail forwarding confirmation survives inbox retention and cannot be downgraded by later mail', async context => {
  const pg=new PGlite();
  context.after(()=>pg.close());
  await pg.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create table inbound_verification_messages(
      source_gmail text,target_account_email text,message_type text,auto_confirm_status text,
      confirmed_at timestamptz,received_at timestamptz not null default now()
    );
    insert into inbound_verification_messages(source_gmail,target_account_email,message_type,auto_confirm_status)
    values('Example@gmail.com','inbound@advpro.app','forwarding_confirmation','confirmed'),
          ('pending@gmail.com','inbound@advpro.app','forwarding_confirmation','pending');
  `);
  await pg.exec(await readFile(new URL('../supabase/migrations/20261205130000_persist_gmail_forwarding_confirmations.sql',import.meta.url),'utf8'));
  await pg.exec(`
    insert into inbound_verification_messages(source_gmail,target_account_email,message_type,auto_confirm_status)
    values ('example@gmail.com','inbound@advpro.app','forwarding_confirmation','pending'),
           ('second@gmail.com','inbound@advpro.app','forwarding_confirmation','pending'),
           ('wrong@gmail.com','inbound@advpro.app','verification_code','confirmed');
    update inbound_verification_messages set auto_confirm_status='confirmed' where source_gmail='second@gmail.com';
    update inbound_verification_messages set auto_confirm_status='manual_required' where source_gmail='second@gmail.com';
    delete from inbound_verification_messages;
  `);
  const {rows}=await pg.query('select email from gmail_forwarding_confirmations order by email');
  assert.deepEqual(rows.map(row=>row.email),['example@gmail.com','second@gmail.com']);
  const {rows:[privileges]}=await pg.query("select has_table_privilege('anon','gmail_forwarding_confirmations','SELECT') as anon, has_table_privilege('service_role','gmail_forwarding_confirmations','SELECT') as service");
  assert.deepEqual(privileges,{anon:false,service:true});
});

test('settings radar shows stored confirmation and inventory before mail refresh', async () => {
  const admin=await readFile(new URL('../ui/admin-dashboard.html',import.meta.url),'utf8');
  const start=admin.indexOf('  function gmailAddress('), end=admin.indexOf('  function radarDurationValue(',start);
  const state={data:{
    accounts:[{id:'active',mailbox_alias:'kept@gmail.com'},{id:'other',mailbox_alias:'pending@gmail.com'}],
    inboundVerificationConfirmations:[{email:'kept@gmail.com'}],
    inboundVerificationMessages:[{source_gmail:'kept@gmail.com',target_account_email:'inbound@advpro.app',
      message_type:'forwarding_confirmation',auto_confirm_status:'pending',received_at:'2026-12-05T09:00:00Z'}],
  }};
  const accounts=runInNewContext(admin.slice(start,end)+'\nradarAccounts;', {state});
  assert.equal(accounts().length,2);
  assert.equal(accounts()[0].id,'active');
  assert.equal(accounts()[0].confirmed,true);
  assert.equal(accounts()[1].confirmed,false);
  state.data.inboundVerificationMessages=[];
  assert.equal(accounts()[0].confirmed,true);
  assert.equal(accounts()[0].lastMessage,null);
});

test('the admin panel lists five names but offers only four assignable PIN fields', async()=>{
  const html=await readFile(new URL('../ui/admin-dashboard.html', import.meta.url),'utf8');
  const grid=html.slice(html.indexOf(`'<div class="ap-profile-grid"`),html.indexOf(`'<button type="button" id="apToggleProfilePins"`)).trim();
  const markup=runInNewContext(grid+"''");
  assert.deepEqual(Array.from(markup.matchAll(/class="ap-profile-label" dir="ltr">([^<]+)</g),m=>m[1]),['1 P','2 P','3 P','4 P','5 P']);
  assert.equal((markup.match(/apNewProfilePin/g)||[]).length,4);
  assert.match(markup,/ap-profile-reserved[^]*5 P[^]*خارج التوزيع/);
  assert.doesNotMatch(markup.split('ap-profile-reserved')[1],/<input/);
});
