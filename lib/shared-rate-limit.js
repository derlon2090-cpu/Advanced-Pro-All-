import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';

export function trustedClientIp(request) {
  // Vercel overwrites both forwarding headers before invoking a Function.
  const candidates = process.env.VERCEL
    ? [request.headers?.['x-vercel-forwarded-for'], request.headers?.['x-forwarded-for']]
    : [request.socket?.remoteAddress, request.headers?.['x-forwarded-for'], request.headers?.['x-real-ip']];
  for (const candidate of candidates) {
    const value = String(candidate || '').split(',')[0].trim();
    if (isIP(value)) return value;
  }
  return process.env.VERCEL ? null : '127.0.0.1';
}

export async function takePublicRateLimit({ db, request, scope, limit, windowSeconds, subject = '' }) {
  const ip = trustedClientIp(request), secret = process.env.DEVICE_BINDING_SECRET;
  if (!ip || !secret) return null;
  const session = String(request.headers?.cookie || '').split(';').map(value => value.trim())
    .find(value => value.startsWith('advpro_public_preauth=')) || '';
  const keyHash = createHmac('sha256', secret).update(JSON.stringify([scope, ip, subject, session])).digest('hex');
  try {
    const result = await db('rpc/take_public_rate_limit', {
      method:'POST', body:JSON.stringify({ p_scope:scope, p_key_hash:keyHash, p_limit:limit, p_window_seconds:windowSeconds }),
    });
    if (!result.ok) return null;
    const allowed = await result.json();
    return typeof allowed === 'boolean' ? allowed : null;
  } catch { return null; }
}
