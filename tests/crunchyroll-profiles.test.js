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
    const pins = account.crunchyroll_profiles.map(profile => decryptPassword(profile.pin));
    assert.equal(new Set(pins).size, 4);
    assert.ok(pins.every(pin => /^\d{4}$/.test(pin)));
    assert.deepEqual(profileForAssignment({profile_number:3}, account), {name:'3',pin:pins[2]});
    assert.equal(profileForAssignment({profile_number:null}, account), null);
    assert.equal(profileForAssignment({profile_number:5}, account), null);
    assert.equal(profileForAssignment({profile_number:3}, {crunchyroll_profiles:[...account.crunchyroll_profiles.slice(0,2),{name:'3',pin:'9827'}]}), null);
    assert.deepEqual(profileForAssignment({profile_number:3}, {crunchyroll_profiles:[
      {name:'1',pin:'1723'}, {name:'2',pin:'4321'}, {name:'3',pin:'9827'}, {name:'4',pin:'3957'},
    ]}), {name:'3',pin:'9827'});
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
