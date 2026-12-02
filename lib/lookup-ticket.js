import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const key = () => createHash('sha256').update(String(process.env.DEVICE_BINDING_SECRET || '')).digest();
const address = request => String(request.headers?.['x-forwarded-for'] || request.headers?.['x-real-ip'] || 'unknown').split(',')[0].trim();
const addressTag = request => createHash('sha256').update(address(request)).digest('hex').slice(0, 16);

export function issueLookupTicket(request, trackingToken) {
  if (!process.env.DEVICE_BINDING_SECRET) throw new Error('DEVICE_BINDING_SECRET is not configured');
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key(), iv);
  const plaintext = `${trackingToken}|${Math.floor(Date.now() / 1000) + 120}|${addressTag(request)}`;
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `lt_${iv.toString('base64url')}${cipher.getAuthTag().toString('base64url')}${encrypted.toString('base64url')}`;
}

export function resolveLookupTicket(request, ticket) {
  try {
    if (!process.env.DEVICE_BINDING_SECRET || !/^lt_[A-Za-z0-9_-]{80,240}$/.test(String(ticket || ''))) return null;
    const compact = String(ticket).slice(3), iv = compact.slice(0, 16), tag = compact.slice(16, 38), ciphertext = compact.slice(38);
    if (!iv || !tag || !ciphertext) return null;
    const decipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    const [token, expires, boundAddress] = Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64url')), decipher.final()]).toString('utf8').split('|');
    return /^[A-Za-z0-9_-]{16,128}$/.test(token) && Number(expires) > Math.floor(Date.now() / 1000) && boundAddress === addressTag(request) ? token : null;
  } catch { return null; }
}
