import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import { upstreamError } from './lookup-diagnostics.js';
import { crunchyrollNetwork } from './crunchyroll-network.js';

export function trustedClientIp(request) {
  if (request.headers?.['x-advpro-geo-assertion'] !== undefined) {
    const network = crunchyrollNetwork(request);
    if (network.source === 'unverified_proxy') return null;
    if (network.clientIp) return network.clientIp;
  }
  // Vercel overwrites both forwarding headers before invoking a Function.
  const onVercel = Boolean(process.env.VERCEL || process.env.VERCEL_ENV === 'production');
  const candidates = onVercel
    ? [request.headers?.['x-vercel-forwarded-for'], request.headers?.['x-forwarded-for']]
    : [request.socket?.remoteAddress, request.headers?.['x-forwarded-for'], request.headers?.['x-real-ip']];
  for (const candidate of candidates) {
    const value = String(candidate || '').split(',')[0].trim();
    if (isIP(value)) return value;
  }
  return onVercel ? null : '127.0.0.1';
}

export async function takePublicRateLimit({ db, request, scope, limit, windowSeconds, subject = '', strict = false }) {
  const ip = trustedClientIp(request), secret = process.env.DEVICE_BINDING_SECRET;
  if (!ip || !secret) return null;
  const keyHash = createHmac('sha256', secret).update(JSON.stringify([scope, ip, subject])).digest('hex');
  try {
    const result = await db('rpc/take_public_rate_limit', {
      method:'POST', body:JSON.stringify({ p_scope:scope, p_key_hash:keyHash, p_limit:limit, p_window_seconds:windowSeconds }),
    });
    if (!result.ok && strict) throw await upstreamError(result);
    if (!result.ok) return null;
    const allowed = await result.json();
    return typeof allowed === 'boolean' ? allowed : null;
  } catch (error) { if (strict) throw error; return null; }
}
