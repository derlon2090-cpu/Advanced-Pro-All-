import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { buildSallaCouponPayload } from '../lib/salla-referral-coupons.js';
import { syncLateSallaOrders } from '../lib/salla-late-orders.js';
import { createHmac } from 'node:crypto';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

test('Salla referral coupon is single-use and expires on the configured date', () => {
  const payload = buildSallaCouponPayload({ code: 'ADVPRO-22-9X4A', type: 'percentage', amount: 25, expiryDays: 14 });
  assert.equal(payload.code, 'ADVPRO-22-9X4A');
  assert.equal(payload.usage_limit, 1);
  assert.equal(payload.usage_limit_per_user, 1);
  assert.equal(payload.type, 'percentage');
  assert.equal(payload.amount, 25);
  assert.equal(payload.free_shipping, false);
  assert.equal(payload.exclude_sale_products, false);
  assert.ok(new Date(payload.expiry_date) > new Date(payload.start_date));
});

test('referral migration blocks self-referral and issues a new milestone every target cycle', async () => {
  const migration = await read('supabase/migrations/030_automation_coupons_inventory_kpis.sql');
  assert.match(migration, /self_referral_blocked/);
  assert.match(migration, /customer_phone/);
  assert.match(migration, /customer_email/);
  assert.match(migration, /locked_device_fingerprint_hash/);
  assert.match(migration, /last_lookup_ip_hash/);
  assert.match(migration, /mod\(v_count,v_target\)=0/);
  assert.doesNotMatch(migration, /expires_at\s*=\s*expires_at\s*\+/);
});

test('paid Salla events provision instantly and send service-specific onboarding', async () => {
  const webhook = await read('api/webhooks/salla.js');
  assert.match(webhook, /order\.payment\.updated/);
  assert.match(webhook, /assign_order_to_available_account/);
  assert.match(webhook, /auto_provisioned_at/);
  assert.match(webhook, /sendOnboardingEmail/);
  assert.match(webhook, /servicePortalUrl/);
});

test('late Salla sync verifies paid orders and reuses signed idempotent webhook ingestion', async () => {
  const previous=process.env.SALLA_WEBHOOK_SECRET;
  process.env.SALLA_WEBHOOK_SECRET='test-secret';
  const calls=[];
  const fetcher=async url=>Response.json(url.endsWith('/orders?per_page=10&page=1') ? { data:[{id:42}] } : { data:{ id:42, payment_status:'paid', updated_at:'2026-12-11' } });
  const webhook=async (request,response)=>{
    const raw=Buffer.from(request.body);
    assert.equal(request.headers['x-salla-signature'],createHmac('sha256','test-secret').update(raw).digest('hex'));
    calls.push(JSON.parse(raw.toString()));
    return response.status(200).json({ accepted:true, assigned:true });
  };
  try {
    const result=await syncLateSallaOrders({ accessToken:'token', merchantId:'merchant', fetcher, webhook });
    assert.equal(result.assigned,1);
    assert.equal(result.nextPage,null);
    assert.equal(calls[0].event_id,'manual-sync:42:2026-12-11');
    assert.equal(calls[0].merchant.id,'merchant');
  } finally { if(previous===undefined)delete process.env.SALLA_WEBHOOK_SECRET;else process.env.SALLA_WEBHOOK_SECRET=previous; }
});

test('inventory health cron is protected, quarantines failures and feeds the admin bell daily', async () => {
  const [cron, config] = await Promise.all([read('lib/cron-handlers.js'), read('vercel.json')]);
  assert.match(cron, /inventoryHealth/);
  assert.match(cron, /operational_status:quarantine\?'quarantined':'available'/);
  assert.match(cron, /admin_notifications/);
  assert.match(cron, /emailRadarHeartbeat/);
  assert.match(cron, /sendTelegramAlert/);
  const vercel = JSON.parse(config);
  assert.ok(vercel.crons.some(item => item.path === '/api/cron/inventory-health' && item.schedule === '0 10 * * *'));
});

test('device mismatch is recorded without an automatic cooldown while enumeration remains guarded', async () => {
  const [migration, fairPolicy, verifier, chatgpt, crunchyroll, compensation] = await Promise.all([
    read('supabase/migrations/032_security_cooldown_enumeration_health.sql'),
    read('supabase/migrations/041_fair_device_and_enumeration_policy.sql'),
    read('lib/verify-device-api.js'), read('api/public/chatgpt.js'),
    read('api/public/crunchyroll.js'), read('api/public/compensate.js'),
  ]);
  assert.match(migration, /cooldown_until/);
  assert.match(migration, /interval '12 hours'/);
  assert.match(migration, /record_order_security_strike/);
  assert.match(migration, /admin_unlock_order_cooldown/);
  assert.match(verifier, /bindingError\(response, order\)/);
  assert.match(fairPolicy, /DEVICE_MISMATCH','ORDER_ENUMERATION_ATTACK/);
  assert.match(fairPolicy, /v_reset_used < 1/);
  assert.doesNotMatch(chatgpt, /strikeAndRespond/);
  assert.doesNotMatch(crunchyroll, /strikeAndRespond/);
  assert.doesNotMatch(compensation, /registerSecurityStrike/);
  assert.match(compensation, /duplicateEvidence/);
});

test('enumeration shield blocks only after more than ten guesses inside five minutes', async () => {
  const [migration, guard, home, anime, gpt] = await Promise.all([
    read('supabase/migrations/041_fair_device_and_enumeration_policy.sql'),
    read('lib/order-enumeration.js'), read('ui/single-order-home.html'),
    read('api/public/crunchyroll.js'), read('api/public/chatgpt.js'),
  ]);
  assert.match(migration, /interval '5 minutes'/);
  assert.match(migration, /v_count > 10/);
  assert.match(migration, /v_count <= 10/);
  assert.match(migration, /interval '30 minutes'/);
  assert.match(guard, /check_order_enumeration_limit/);
  assert.match(guard, /lookupAnchor/);
  assert.match(home, /ap_lookup_anchor/);
  assert.match(anime, /enforceOrderEnumeration/);
  assert.match(gpt, /enforceOrderEnumeration/);
});

test('admin system health uses the internal bell and renewal checkout becomes urgent at 48 hours', async () => {
  const [adminApi, dashboard, tracking] = await Promise.all([
    read('api/admin/operations.js'), read('ui/admin-dashboard.html'), read('ui/order-track.html'),
  ]);
  assert.match(adminApi, /test_system_health/);
  assert.match(adminApi, /manual-health-check/);
  assert.match(dashboard, /حالة الأنظمة الحيّة/);
  assert.match(dashboard, /جرس لوحة الإدارة/);
  assert.doesNotMatch(dashboard, /Telegram Bot|بوت تنبيهات تيليجرام/);
  assert.match(tracking, /48\*60\*60\*1000/);
  assert.match(tracking, /تجديد الاشتراك الآن/);
});
