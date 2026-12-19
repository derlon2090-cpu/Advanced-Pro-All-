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
