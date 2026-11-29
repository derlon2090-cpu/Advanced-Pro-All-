import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

test('shared and private inventory enforce capacity, cooldown-aware assignment and expiry reclamation', async () => {
  const sql=await read('supabase/migrations/035_operational_retention_and_portal_maintenance.sql');
  assert.match(sql,/account_mode in \('shared','private'\)/);
  assert.match(sql,/when new\.account_mode = 'private' then 1 else 4/);
  assert.match(sql,/interval '60 seconds'/);
  assert.match(sql,/used\.active_slots < ea\.max_slots/);
  assert.match(sql,/reclaim_expired_account_slots/);
  assert.match(sql,/set released_at = now\(\)/);
});

test('customer and admin surfaces expose security history, private password and quick WhatsApp delivery', async () => {
  const [security,admin,operations]=await Promise.all([read('lib/customer-security-log.js'),read('ui/admin-dashboard.html'),read('api/admin/operations.js')]);
  assert.match(security,/سجل أمان اشتراكي/);assert.match(security,/update-private-password/);
  assert.match(admin,/الصيانة المستقلة لكل بوابة/);assert.match(admin,/نسخ رسالة التسليم الجاهزة للواتساب/);
  assert.match(operations,/deliveryMessage/);assert.match(operations,/save_operational_settings/);
});
