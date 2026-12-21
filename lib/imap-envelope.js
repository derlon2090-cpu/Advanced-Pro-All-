import { createDecipheriv } from 'node:crypto';

export const PREFIX = 'imap:v1:';
export const IV_BYTES = 12;
export const TAG_BYTES = 16;

export function encryptionKey(secret) {
  if (Buffer.isBuffer(secret) && secret.length === 32) return secret;
  if (typeof secret === 'string') {
    if (/^[a-fA-F0-9]{64}$/.test(secret)) return Buffer.from(secret, 'hex');
    const decoded = Buffer.from(secret, 'base64');
    if (decoded.length === 32 && decoded.toString('base64') === secret) return decoded;
    if (Buffer.byteLength(secret) === 32) return Buffer.from(secret);
  }
  throw new Error('IMAP_ENCRYPTION_KEY must contain 32 bytes');
}

// Authenticate the envelope only. Never decode or return the payload.
export function checkImapEncryption(payload, secret = process.env.IMAP_ENCRYPTION_KEY) {
  if (payload === null) return 'disabled';
  if (typeof payload !== 'string' || !payload.startsWith(PREFIX)) return 'needs_update';
  const encoded = payload.slice(PREFIX.length);
  const bytes = Buffer.from(encoded, 'base64url');
  const offset = IV_BYTES + TAG_BYTES;
  if (bytes.length <= offset || bytes.toString('base64url') !== encoded) return 'needs_update';
  let key;
  try { key = encryptionKey(secret); } catch { return 'unavailable'; }
  try {
    const verifier = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES });
    verifier.setAAD(Buffer.from(PREFIX));
    verifier.setAuthTag(bytes.subarray(IV_BYTES, offset));
    // Node emits transient bytes before final authenticates the tag. Wipe them immediately.
    verifier.update(bytes.subarray(offset)).fill(0);
    verifier.final().fill(0);
    return 'valid';
  } catch {
    return 'needs_update';
  } finally {
    if (key !== secret) key.fill(0);
  }
}
