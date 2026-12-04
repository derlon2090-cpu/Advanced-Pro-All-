import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

test('generic device lock permits only the guarded TV reset and admin unlock', async t => {
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.exec(`
    create role anon; create role authenticated; create role service_role;
    create table orders (
      id text primary key, service_type text,
      bound_stream_device_type text, bound_stream_device_name text,
      bound_stream_device_fingerprint text, bound_stream_at timestamptz,
      crunchyroll_device_permanently_locked boolean not null default false,
      crunchyroll_locked_device_type text, crunchyroll_locked_device_label text,
      crunchyroll_locked_screen_fingerprint text,
      crunchyroll_tv_reset_count integer not null default 0,
      crunchyroll_tv_reset_expected_fingerprint text
    );
  `);
  await pg.exec(await readFile(new URL('../supabase/migrations/20261204000000_permanent_stream_device.sql', import.meta.url), 'utf8'));
  await pg.exec(await readFile(new URL('../supabase/migrations/20261204090000_crunchyroll_device_lock_reset_compatibility.sql', import.meta.url), 'utf8'));
  await pg.exec(`
    insert into orders(id,service_type,bound_stream_device_type,bound_stream_device_name,
      bound_stream_device_fingerprint,crunchyroll_device_permanently_locked,
      crunchyroll_locked_device_type,crunchyroll_locked_device_label,
      crunchyroll_locked_screen_fingerprint)
    values ('tv','crunchyroll','tv','Living room','screen-1',true,'other_device','Living room','screen-1'),
      ('admin','crunchyroll','tv','Bedroom','screen-2',true,'other_device','Bedroom','screen-2'),
      ('other','chatgpt','apple','Phone','phone-1',false,null,null,null);
  `);

  await assert.rejects(pg.exec("update orders set bound_stream_device_type='apple' where id='tv'"), /STREAM_DEVICE_PERMANENTLY_LOCKED/);
  await assert.rejects(pg.exec("update orders set bound_stream_device_fingerprint=null, crunchyroll_tv_reset_count=1, crunchyroll_tv_reset_expected_fingerprint='wrong' where id='tv'"), /STREAM_DEVICE_PERMANENTLY_LOCKED/);
  await pg.exec("update orders set bound_stream_device_fingerprint=null, crunchyroll_tv_reset_count=1, crunchyroll_tv_reset_expected_fingerprint='screen-1' where id='tv'");
  assert.equal((await pg.query("select device_permanently_locked from orders where id='tv'")).rows[0].device_permanently_locked, true);

  await pg.exec(`update orders set crunchyroll_device_permanently_locked=false,
    crunchyroll_locked_device_type=null, crunchyroll_locked_device_label=null,
    crunchyroll_locked_screen_fingerprint=null, bound_stream_device_type=null,
    bound_stream_device_name=null, bound_stream_device_fingerprint=null where id='admin'`);
  assert.equal((await pg.query("select device_permanently_locked from orders where id='admin'")).rows[0].device_permanently_locked, false);
  await assert.rejects(pg.exec("update orders set bound_stream_device_type='tv' where id='other'"), /STREAM_DEVICE_PERMANENTLY_LOCKED/);
});
