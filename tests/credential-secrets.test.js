import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { createCrunchyrollProfiles, profileForAssignment } from '../lib/crunchyroll-seat.js';
import { decryptTotpSecret, encryptTotpSecret } from '../lib/credential-secrets.js';

test('account secrets are authenticated ciphertext and fixed profile PINs remain unchanged', () => {
  const previous = process.env.CREDENTIALS_ENCRYPTION_KEY;
  process.env.CREDENTIALS_ENCRYPTION_KEY = 'isolated-test-key';
  try {
    const first = encryptTotpSecret('JBSWY3DPEHPK3PXP');
    const second = encryptTotpSecret('JBSWY3DPEHPK3PXP');
    assert.notEqual(first, second);
    assert.equal(decryptTotpSecret(first), 'JBSWY3DPEHPK3PXP');
    assert.equal(decryptTotpSecret('JBSWY3DPEHPK3PXP'), null);
    assert.equal(decryptTotpSecret(first.slice(0, -2) + 'xx'), null);
    const account = { crunchyroll_profiles:createCrunchyrollProfiles() };
    assert.notEqual(JSON.stringify(account).includes('1723'), true);
    assert.deepEqual([1,2,3,4].map(number => profileForAssignment({ profile_number:number }, account).pin), ['1723','4321','9827','3957']);
    assert.equal(profileForAssignment({profile_number:1}, {crunchyroll_profiles:[{name:'1',pin:'1723'}]}), null);
  } finally {
    if (previous === undefined) delete process.env.CREDENTIALS_ENCRYPTION_KEY;
    else process.env.CREDENTIALS_ENCRYPTION_KEY = previous;
  }
});

test('migration restricts views and functions and rate decisions are atomic in PostgreSQL', async () => {
  const pg = new PGlite();
  try {
    await pg.exec(`
      create role anon; create role authenticated; create role service_role;
      create table public.email_accounts(id uuid primary key, totp_secret text,
        crunchyroll_profiles jsonb default '[]'::jsonb);
      insert into public.email_accounts(id,totp_secret) values
        ('00000000-0000-0000-0000-000000000001','JBSWY3DPEHPK3PXP');
      create view public.admin_capacity_radar as select 1 as n;
      create view public.admin_password_rotation_queue as select 1 as n;
      create function public.example_definer() returns integer language sql
        security definer set search_path = public as 'select 1';
      create schema extensions;
      create function public.example_extension_definer() returns integer language sql
        security definer set search_path = pg_catalog, public, extensions as 'select 1';
    `);
    await pg.exec(await readFile(new URL('../supabase/migrations/20261203050000_secrets_views_and_shared_limits.sql', import.meta.url), 'utf8'));
    const { rows:[state] } = await pg.query(`select
      has_function_privilege('anon','public.example_definer()','EXECUTE') anon_exec,
      has_function_privilege('service_role','public.example_definer()','EXECUTE') service_exec,
      (select reloptions @> array['security_invoker=true'] from pg_class where oid='public.admin_capacity_radar'::regclass) invoker,
      (select convalidated from pg_constraint where conname='email_accounts_totp_secret_encrypted') validated,
      (select exists(select 1 from unnest(proconfig) setting where setting like 'search_path=public,%pg_temp%')
        from pg_proc where oid='public.example_definer()'::regprocedure) safe_path,
      (select exists(select 1 from unnest(proconfig) setting where setting like 'search_path=pg_catalog, public, extensions,%pg_temp%')
        from pg_proc where oid='public.example_extension_definer()'::regprocedure) extension_path`);
    assert.deepEqual(state, { anon_exec:false, service_exec:true, invoker:true, validated:false, safe_path:true, extension_path:true });
    const key = 'a'.repeat(64);
    const { rows } = await pg.query(`select public.take_public_rate_limit('portal',$1,2,60) as allowed`,[key]);
    assert.equal(rows[0].allowed, true);
    assert.equal((await pg.query(`select public.take_public_rate_limit('portal',$1,2,60) as allowed`,[key])).rows[0].allowed, true);
    assert.equal((await pg.query(`select public.take_public_rate_limit('portal',$1,2,60) as allowed`,[key])).rows[0].allowed, false);
  } finally { await pg.close(); }
});
