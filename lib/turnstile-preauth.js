import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isOfficialHost, requestHost } from './host-routing.js';
import { requireTurnstile, verifyTurnstileToken } from './turnstile.js';

const cookieName = 'advpro_preauth';
const maxAge = 15 * 60;
const secret = () => process.env.DEVICE_BINDING_SECRET;
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const sign = value => createHmac('sha256', secret()).update(value).digest('base64url');
const clientIp = request => String(request.headers?.['x-forwarded-for'] || request.headers?.['x-real-ip'] || '').split(',')[0].trim();

const tokenFromRequest = request => String(request.headers?.cookie || '').split(';').map(value => value.trim())
  .find(value => value.startsWith(cookieName + '='))?.slice(cookieName.length + 1);

export function validTurnstilePreauth(request) {
  if (!secret()) return false;
  const token = decodeURIComponent(tokenFromRequest(request) || '');
  try {
    const [payload, supplied] = token.split('.');
    if (!payload || !supplied) return false;
    const expected = sign(payload);
    if (supplied.length !== expected.length || !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) return false;
    const value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return value.v === 1 && value.host === requestHost(request) && Number(value.exp) > Math.floor(Date.now() / 1000)
      && /^[a-f0-9]{24}$/.test(value.nonce || '');
  } catch {
    return false;
  }
}

export async function requireTurnstileOrPreauth(request, response) {
  return validTurnstilePreauth(request) || requireTurnstile(request, response);
}

export async function handleTurnstilePreauth(request, response) {
  response.setHeader('Cache-Control', 'private, no-store');
  if (request.method !== 'POST') return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
  const host = requestHost(request);
  if (!isOfficialHost(host) || host === 'waleed.advpro.app') return response.status(403).json({ message: 'طلب غير مسموح.' });
  if (!secret()) return response.status(503).json({ message: 'تعذر تجهيز الجلسة الآمنة مؤقتًا.' });
  const token = request.body?.turnstileToken || request.body?.['cf-turnstile-response']
    || request.headers?.['x-turnstile-token'] || request.headers?.['cf-turnstile-response'];
  const verified = await verifyTurnstileToken({ token, remoteIp: clientIp(request), expectedHostnames: [host] });
  if (!verified.ok || verified.bypassed || verified.unavailable) {
    return response.status(verified.unavailable ? 503 : 403).json({ code: verified.code || 'TURNSTILE_REJECTED', message: 'تعذر اعتماد الجلسة الآمنة.' });
  }
  const now = Math.floor(Date.now() / 1000);
  const payload = encode({ v: 1, host, iat: now, exp: now + maxAge, nonce: randomBytes(12).toString('hex') });
  response.setHeader('Set-Cookie', `${cookieName}=${encodeURIComponent(payload + '.' + sign(payload))}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`);
  return response.status(200).json({ ok: true, expiresIn: maxAge });
}
