import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const ticketSecret = () => process.env.LOOKUP_TICKET_SECRET || process.env.DEVICE_BINDING_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY;
const key = () => createHash('sha256').update(String(ticketSecret() || '')).digest();
const address = request => String(request.headers?.['x-forwarded-for'] || request.headers?.['x-real-ip'] || 'unknown').split(',')[0].trim();
const addressTag = request => createHash('sha256').update(address(request)).digest('hex').slice(0, 16);

export function issueLookupTicket(request, trackingToken) {
  if (!ticketSecret()) throw new Error('Lookup ticket secret is not configured');
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key(), iv);
  // The lookup and verification calls can be routed through different Cloudflare/
  // Vercel edges, so their forwarded client address is not a stable session key.
  // Keep the ticket short-lived and authenticated, while device ownership remains
  // enforced by the one-time challenge and strict device binding that follow.
  const plaintext = `2|${trackingToken}|${Math.floor(Date.now() / 1000) + 300}`;
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `lt_${iv.toString('base64url')}${cipher.getAuthTag().toString('base64url')}${encrypted.toString('base64url')}`;
}

export function resolveLookupTicket(request, ticket) {
  try {
    if (!ticketSecret() || !/^lt_[A-Za-z0-9_-]{70,240}$/.test(String(ticket || ''))) return null;
    const compact = String(ticket).slice(3), iv = compact.slice(0, 16), tag = compact.slice(16, 38), ciphertext = compact.slice(38);
    if (!iv || !tag || !ciphertext) return null;
    const decipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    const parts = Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64url')), decipher.final()]).toString('utf8').split('|');
    const current = parts[0] === '2';
    const [token, expires, boundAddress] = current ? [parts[1], parts[2], null] : parts;
    const validLegacyAddress = current || boundAddress === addressTag(request);
    return /^[A-Za-z0-9_-]{16,128}$/.test(token) && Number(expires) > Math.floor(Date.now() / 1000) && validLegacyAddress ? token : null;
  } catch { return null; }
}
