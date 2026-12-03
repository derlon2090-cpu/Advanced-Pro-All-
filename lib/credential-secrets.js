import { decryptPassword, encryptPassword } from './account-credentials.js';
import { normalizeTotpSecret } from './totp.js';

const prefix = 'enc:v2:';

export function encryptTotpSecret(value) {
  const secret = normalizeTotpSecret(value);
  return prefix + Buffer.from(JSON.stringify(encryptPassword(secret))).toString('base64url');
}

export function decryptTotpSecret(value) {
  if (typeof value !== 'string' || !value.startsWith(prefix)) return null;
  try {
    const payload = JSON.parse(Buffer.from(value.slice(prefix.length), 'base64url').toString('utf8'));
    const secret = decryptPassword(payload);
    return secret ? normalizeTotpSecret(secret) : null;
  } catch { return null; }
}
