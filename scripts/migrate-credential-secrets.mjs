import { createCrunchyrollProfiles } from '../lib/crunchyroll-seat.js';
import { decryptPassword, encryptPassword } from '../lib/account-credentials.js';
import { decryptTotpSecret, encryptTotpSecret } from '../lib/credential-secrets.js';
import { normalizeTotpSecret } from '../lib/totp.js';

const apply = process.argv.includes('--apply');
const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key || !process.env.CREDENTIALS_ENCRYPTION_KEY) {
  throw new Error('SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and CREDENTIALS_ENCRYPTION_KEY are required');
}
const headers = { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json' };
const request = async (path, options = {}) => {
  const response = await fetch(`${url}/rest/v1/${path}`, { ...options, headers: { ...headers, ...(options.headers || {}) } });
  if (!response.ok) throw new Error(`Supabase request failed: ${response.status}`);
  return response;
};
const legacyPins = ['1723', '4321', '9827', '3957'];
const stats = { accounts: 0, totp: 0, profile_accounts: 0, missing_profiles: 0, legacy_pin_accounts: 0, updated: 0 };
let cursor = '';
for (;;) {
  const params = new URLSearchParams({ select:'id,service_type,totp_secret,crunchyroll_profiles', order:'id.asc', limit:'200' });
  if (cursor) params.set('id', `gt.${cursor}`);
  const rows = await (await request(`email_accounts?${params}`)).json();
  if (!rows.length) break;
  for (const account of rows) {
    stats.accounts++;
    const update = {};
    if (account.totp_secret) {
      if (account.totp_secret.startsWith('enc:v2:')) {
        if (!decryptTotpSecret(account.totp_secret)) throw new Error(`Unreadable TOTP ciphertext for account ${account.id}`);
      } else {
        normalizeTotpSecret(account.totp_secret);
        update.totp_secret = encryptTotpSecret(account.totp_secret);
        stats.totp++;
      }
    }
    if (account.service_type === 'crunchyroll') {
      const profiles = account.crunchyroll_profiles;
      if (!Array.isArray(profiles) || profiles.length === 0) {
        update.crunchyroll_profiles = createCrunchyrollProfiles();
        stats.missing_profiles++;
      } else {
        if (profiles.length !== 4) throw new Error(`Unexpected profile count for account ${account.id}`);
        const changed = profiles.map((profile, index) => {
          if (String(profile?.name) !== String(index + 1)) throw new Error(`Unexpected profile name for account ${account.id}`);
          if (typeof profile.pin === 'string' && /^\d{4}$/.test(profile.pin)) return { name:profile.name, pin:encryptPassword(profile.pin) };
          if (!/^\d{4}$/.test(decryptPassword(profile.pin) || '')) throw new Error(`Unreadable PIN for account ${account.id}`);
          return profile;
        });
        if (profiles.every((profile, index) => (typeof profile.pin === 'string' ? profile.pin : decryptPassword(profile.pin)) === legacyPins[index])) stats.legacy_pin_accounts++;
        if (changed.some((profile, index) => profile !== profiles[index])) {
          update.crunchyroll_profiles = changed;
          stats.profile_accounts++;
        }
      }
    }
    if (Object.keys(update).length) {
      if (apply) await request(`email_accounts?id=eq.${encodeURIComponent(account.id)}`, {
        method:'PATCH', headers:{Prefer:'return=minimal'}, body:JSON.stringify(update),
      });
      stats.updated++;
    }
  }
  cursor = rows.at(-1).id;
}
console.log(JSON.stringify({ mode:apply?'applied':'dry-run', ...stats }));
