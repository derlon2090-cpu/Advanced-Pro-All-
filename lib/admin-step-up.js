import { generateTotp, normalizeTotpSecret } from './totp.js';
import { timingSafeEqual } from 'node:crypto';

export function validMfaCode(value) {
  const configuredSecret = process.env.ADMIN_MFA_TOTP_SECRET;
  if (!configuredSecret) return false;
  let secret;
  try { secret = normalizeTotpSecret(configuredSecret); } catch { return false; }
  const supplied = String(value || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(supplied)) return false;
  return [-30_000, 0, 30_000].some(offset => {
    const expected = generateTotp(secret, { timestamp: Date.now() + offset }).code;
    return timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
  });
}

export function needsAdminCode(request) {
  const route = request.query?._route;
  const settings = request.body?.settings;
  if (request.body?.action === 'save_settings' && settings &&
      ['crunchyroll_portal_url','chatgpt_portal_url','salla_review_url','renewal_store_url'].some(key => Object.hasOwn(settings,key))) return true;
  return route === 'profile-pins' || route === 'revoke-owner-device' ||
    ['generate_shared_rotation_password','sync_shared_rotation_password','rotate_crunchyroll_master',
     'save_crunchyroll_cohort_rotation','save_totp_secret','save_mapping','save_imap_settings',
     'save_crunchyroll_profiles','bulk_import','rotate_password_notify'].includes(request.body?.action);
}
