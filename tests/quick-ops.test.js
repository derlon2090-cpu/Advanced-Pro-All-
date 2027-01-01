import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stockSummary } from '../lib/stock-alerts.js';
import { systemHealth } from '../lib/system-health.js';

test('stock alerts only flag low capacity and parent accounts that expire before active customers', () => {
  const now = Date.parse('2026-12-14T12:00:00Z');
  const at = days => new Date(now + days * 86400000).toISOString();
  const summary = stockSummary([
    { service_type:'crunchyroll', available_slots:4 },
    { service_type:'chatgpt', available_slots:5 },
  ], [
    { id:'a', mailbox_alias:'parent', subscription_expires_at:at(2), account_assignments:[
      { released_at:null, orders:{ status:'active', expires_at:at(10) } },
      { released_at:at(-1), orders:{ status:'active', expires_at:at(12) } },
      { released_at:null, orders:{ status:'cancelled', expires_at:at(12) } },
    ] },
    { id:'b', subscription_expires_at:at(4), account_assignments:[{ released_at:null, orders:{ status:'active', expires_at:at(20) } }] },
  ], { now });
  assert.deepEqual(summary.lowServices.map(item => item.serviceType), ['crunchyroll']);
  assert.equal(summary.expiringAccounts.length, 1);
  assert.equal(summary.expiringAccounts[0].affectedSeats, 1);
});

test('health requires database and verified worker, while idle IMAP health persists until failure', async () => {
  const oldUrl = process.env.SUPABASE_URL, oldKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.SUPABASE_URL = 'https://db.example';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
  const now = Date.parse('2026-12-14T12:00:00Z');
  try {
    const fetcher = async url => url.includes('network-status')
      ? { status:204, headers:new Headers({ 'x-advpro-network-edge':'cloudflare' }) }
      : url.includes('email_accounts')
        ? { ok:true, json:async () => [{ health_checked_at:new Date(now - 5 * 60000).toISOString() }] }
        : { ok:true };
    const healthy = await systemHealth({ fetcher, now });
    assert.equal(healthy.ok, true);
    const stale = await systemHealth({ fetcher:async url => url.includes('email_accounts')
      ? { ok:true, json:async () => [{ health_checked_at:new Date(now - 375 * 60000 - 1).toISOString() }] }
      : fetcher(url), now });
    assert.equal(stale.ok, true);
    assert.equal(stale.checks.mail.ok, true);
    for(const [age,failures,ok] of [[20,0,true],[375,0,true],[5,1,false],[-1,0,false]]){
      const result = await systemHealth({fetcher:async url => url.includes('email_accounts')
        ? {ok:true,json:async()=>[{health_checked_at:new Date(now-age*60000).toISOString(),imap_fail_count:failures}]}
        : fetcher(url),now});
      assert.equal(result.checks.mail.ok,ok);
    }
  } finally {
    if (oldUrl === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = oldUrl;
    if (oldKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY; else process.env.SUPABASE_SERVICE_ROLE_KEY = oldKey;
  }
});

test('built PWA icons have declared PNG dimensions', async () => {
  const manifest = JSON.parse(await readFile(new URL('../assets/manifest.json', import.meta.url)));
  for (const icon of manifest.icons) {
    const bytes = await readFile(new URL(`../${icon.src.slice(1)}`, import.meta.url));
    assert.equal(bytes.subarray(1, 4).toString(), 'PNG');
    const expected = Number.parseInt(icon.sizes, 10);
    assert.equal(bytes.readUInt32BE(16), expected);
    assert.equal(bytes.readUInt32BE(20), expected);
  }
});
