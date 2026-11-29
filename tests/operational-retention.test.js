import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { maintenancePage } from '../lib/maintenance-mode.js';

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
  const [security,passwordApi,admin,operations]=await Promise.all([read('lib/customer-security-log.js'),read('lib/private-password-api.js'),read('ui/admin-dashboard.html'),read('api/admin/operations.js')]);
  assert.match(security,/سجل أمان اشتراكي/);assert.match(security,/update-private-password/);
  assert.match(security,/password:form\.password\.value,confirmation:form\.confirmation\.value/);
  assert.match(passwordApi,/newPassword \|\| request\.body\?\.password/);assert.match(passwordApi,/account_mode !== 'private'/);
  assert.match(admin,/الصيانة المستقلة لكل بوابة/);assert.match(admin,/نسخ رسالة التسليم الجاهزة للواتساب/);
  assert.match(admin,/enhanceExistingAccountModes/);
  assert.match(operations,/deliveryMessage/);assert.match(operations,/save_operational_settings/);assert.match(operations,/save_account_mode/);
});

test('general settings cannot silently overwrite granular maintenance configuration', async () => {
  const operations=await read('api/admin/operations.js'),start=operations.indexOf("action === 'save_settings'"),end=operations.indexOf("action === 'save_imap_settings'");
  const saveSettingsBranch=operations.slice(start,end);
  assert.doesNotMatch(saveSettingsBranch,/settingsUpdate\.maintenance_config/);
  assert.doesNotMatch(saveSettingsBranch,/settingsUpdate\.service_notices/);
});

test('maintenance screen carries a distinct service identity while preserving the shared glass shell', () => {
  const portals={home:{enabled:false},anime:{enabled:true},gpt:{enabled:false},warranty:{enabled:false}};
  const anime=maintenancePage({portal:'anime',message:'رسالة الإدارة',portals});
  const gpt=maintenancePage({portal:'gpt',message:'رسالة الإدارة',portals});
  const warranty=maintenancePage({portal:'warranty',message:'رسالة الإدارة',portals});
  assert.match(anime,/#F47521/);assert.match(anime,/تحديث خوادم الأنمي/);assert.match(anime,/مزامنة البث/);
  assert.match(gpt,/#10A37F/);assert.match(gpt,/رموز التحقق الفورية 2FA/);
  assert.match(warranty,/#F59E0B/);assert.match(warranty,/فترة ضمانك محفوظة/);
  for(const html of [anime,gpt,warranty]){assert.match(html,/#050A18/);assert.match(html,/width:min\(480px,100%\)/);assert.match(html,/رسالة الإدارة/);assert.match(html,/30000/)}
});
