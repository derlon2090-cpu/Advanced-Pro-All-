import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const configuredKey = () => process.env.CREDENTIALS_ENCRYPTION_KEY;
const legacyKey = () => process.env.ENCRYPTION_KEY;
const key = value => createHash('sha256').update(String(value || '')).digest();
const keysForRead = payload => [configuredKey(), ...(payload?.v === 1 ? [legacyKey()] : [])].filter(Boolean);
const configurationError = () => new Error('CREDENTIALS_ENCRYPTION_KEY is not configured');

export function encryptPassword(password) {
  if (!configuredKey()) throw configurationError();
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key(configuredKey()), iv);
  const ciphertext = Buffer.concat([cipher.update(String(password), 'utf8'), cipher.final()]);
  return { v: 2, alg: 'aes-256-gcm', iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') };
}

export function decryptPassword(payload) {
  try {
    if (!payload?.ciphertext || !configuredKey()) return null;
    for (const material of keysForRead(payload)) try {
      const decipher = createDecipheriv('aes-256-gcm', key(material), Buffer.from(payload.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(payload.ciphertext, 'base64')), decipher.final()]).toString('utf8');
    } catch {}
    return null;
  } catch { return null; }
}

export function encryptSensitivePayload(value) {
  if (!configuredKey()) throw configurationError();
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key(configuredKey()), iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return { v: 2, alg: 'aes-256-gcm', iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') };
}

export function decryptSensitivePayload(payload) {
  try {
    if (!payload?.ciphertext || !configuredKey()) return null;
    for (const material of keysForRead(payload)) try {
      const decipher = createDecipheriv('aes-256-gcm', key(material), Buffer.from(payload.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
      return JSON.parse(Buffer.concat([decipher.update(Buffer.from(payload.ciphertext, 'base64')), decipher.final()]).toString('utf8'));
    } catch {}
    return null;
  } catch { return null; }
}
