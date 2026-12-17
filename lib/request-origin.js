import { requestHost } from './host-routing.js';

const allowedHosts = new Set(['advpro.app', 'anime.advpro.app', 'gpt.advpro.app', 'warranty.advpro.app', 'my.advpro.app', 'waleed.advpro.app']);

export function disallowedMutationOrigin(request) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) return false;
  if (String(request.headers?.['sec-fetch-site'] || '').toLowerCase() === 'cross-site') return true;
  const origin = request.headers?.origin;
  if (!origin) return process.env.VERCEL_ENV === 'production';
  const host = requestHost(request);
  if (!allowedHosts.has(host)) return true;
  try { return new URL(origin).origin !== `https://${host}`; }
  catch { return true; }
}
