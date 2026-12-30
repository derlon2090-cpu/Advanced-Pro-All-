import { signedOrderBinding } from './device-binding.js';
import { isLookupTicket, isTrackingToken } from './lookup-format.js';
import { safeEqualSecret } from './timing-safe.js';
import { createHmac, createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const ticketSecret = () => process.env.LOOKUP_TICKET_SECRET || process.env.DEVICE_BINDING_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY;
const key = () => createHash('sha256').update(String(ticketSecret() || '')).digest();
const auth=value=>createHmac('sha256',key()).update('lookup:'+value).digest('base64url');

export function issueLookupTicket(request,trackingToken,order_id='') {
  if (!ticketSecret()) throw new Error('Lookup ticket secret is not configured');
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key(), iv);
  // The lookup and verification calls can be routed through different Cloudflare/
  // Vercel edges, so their forwarded client address is not a stable session key.
  // Keep the ticket short-lived and authenticated, while device ownership remains
  // enforced by the one-time challenge and strict device binding that follow.
  const session_proof_hash=order_id && signedOrderBinding(request,order_id)||'';
  const exp=Math.floor(Date.now()/1000)+300;
  const body=[trackingToken,order_id,session_proof_hash,exp].join('|');
  const plaintext=body+'|'+auth(body);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `lt_${iv.toString('base64url')}${cipher.getAuthTag().toString('base64url')}${encrypted.toString('base64url')}`;
}

export function resolveLookupTicket(request, ticket) {
  try {
    if (!ticketSecret() || !isLookupTicket(ticket)) return null;
    const compact = String(ticket).slice(3), iv = compact.slice(0, 16), tag = compact.slice(16, 38), ciphertext = compact.slice(38);
    if (![iv,tag,ciphertext].every(s=>s&&Buffer.from(s,'base64url').toString('base64url')===s))return null;
    const decipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    const parts = Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64url')), decipher.final()]).toString('utf8').split('|');
    const [token,order_id,session_proof_hash,exp,mac]=parts;
    if(parts.length!==5||!safeEqualSecret(mac,auth(parts.slice(0,4).join('|'))))return null;
    if(session_proof_hash&&!safeEqualSecret(session_proof_hash,signedOrderBinding(request,order_id)))return null;
    return isTrackingToken(token)&&Number(exp)>Math.floor(Date.now()/1000)?token:null;
  } catch { return null; }
}
