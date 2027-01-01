import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { compensationEligibility } from '../api/public/compensate.js';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

test('standalone compensation portal exposes secure token and order-number entry flows', async () => {
  const [page, build, vercel] = await Promise.all([
    read('ui/compensate-portal.html'),
    read('scripts/build.mjs'),
    read('vercel.json'),
  ]);
  assert.match(page, /بوابة مراجعة طلبات التعويض/);
  assert.match(page, /warranty\.advpro\.app/);
  assert.match(page, /tokenPattern/);
  assert.match(page, /URLSearchParams\(location\.search\)\.get\('order'\)/);
  assert.match(page, /verifyOrderDevice/);
  assert.match(page, /image\/png,image\/jpeg,image\/webp/);
  assert.match(build, /compensate\.html/);
  assert.match(vercel, /https:\/\/warranty\.advpro\.app/);
});

test('compensation API deduplicates evidence and requires manual approval without returning credentials', async () => {
  const [api, migration, admin] = await Promise.all([
    read('api/public/compensate.js'),
    read('supabase/migrations/026_smart_compensation_portal.sql'),
    read('ui/admin-dashboard.html'),
  ]);
  assert.match(api, /createHash\('sha256'\)\.update\(imageBytes\)/);
  assert.match(api, /duplicateEvidence/);
  assert.match(api,/status:'manual_review'/);
  assert.doesNotMatch(api,/auto_replace_order_account|credentials/);
  assert.match(migration, /compensation_rejected_with_strike/);
  assert.match(admin, /Duplicate Image Hash/);
  assert.match(admin, /اعتماد وتعويض فوري/);
  assert.match(admin, /رفض مع تسجيل مخالفة/);
});

test('order tracking and ChatGPT retain compensation links while Crunchyroll omits self-switching', async () => {
  const pages = await Promise.all([
    read('ui/order-track.html'),
    read('ui/crunchyroll-portal.html'),
    read('ui/chatgpt-portal.html'),
  ]);
  const [tracking,crunchyroll,chatgpt]=pages;
  assert.doesNotMatch(crunchyroll,/helpLink|https:\/\/warranty\.advpro\.app\//);
  for (const page of [tracking,chatgpt]) assert.match(page, /https:\/\/warranty\.advpro\.app\//);
});

test('expired subscriptions and warranties can never receive automatic compensation', () => {
  const now = new Date('2026-11-27T12:00:00.000Z');
  const base = { payment_status: 'paid', status: 'active', has_warranty: true, security_strikes: 0, expires_at: '2026-12-27T12:00:00.000Z', warranty_expires_at: '2026-12-27T12:00:00.000Z' };
  assert.deepEqual(compensationEligibility(base, now), { paid: true, subscriptionActive: true, warrantyActive: true, hasViolation: false, eligible: true, reason: null, errorCode: null });
  const expiredSubscription = compensationEligibility({ ...base, status: 'expired' }, now);
  assert.equal(expiredSubscription.eligible, false);
  assert.equal(expiredSubscription.errorCode, 'WARRANTY_EXPIRED');
  const expiredWarranty = compensationEligibility({ ...base, warranty_expires_at: '2026-11-26T12:00:00.000Z' }, now);
  assert.equal(expiredWarranty.eligible, false);
  assert.equal(expiredWarranty.errorCode, 'WARRANTY_EXPIRED');
});

test('logout declaration is required only on logout and precedes submission in all three entry points', async () => {
  const { withLogoutDeclaration } = await import('../ui/logout-declaration.mjs');
  for(const file of ['seat-help','compensate-portal','order-track']){
    const seat=file==='seat-help';
    const source=await read('ui/'+file+'.html');
    const html=withLogoutDeclaration('<head></head>'+source,seat);
    assert.equal(html.split('id="logoutPledge"').length,2);
    const pledge=html.slice(html.indexOf('id="logoutPledge"')).split('</form>')[0];
    assert.match(pledge,/أؤكد أنني سجّلت الخروج من حساب كرانشي رول على الجهاز المذكور، وأن الصورة تخص هذا الطلب/);
    assert.match(pledge,/فسيُلغى طلب التعويض وسيُحظر وصولك إلى هذا الطلب فقط/);
    assert.match(pledge,/name="logout" value="logout-v2"[^>]*required[^>]*>.*type="submit"/s);
    assert.doesNotMatch(pledge,/<input[^>]+checked/);
    assert.equal(pledge.includes('required disabled'),!seat);
    assert.match(source,/logoutDeclaration:/);
    if(!seat) assert.match(source,/consent.checked=false/);
  }
});
