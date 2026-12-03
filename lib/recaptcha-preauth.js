import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isOfficialHost, requestHost } from './host-routing.js';
import { requireRecaptcha, verifyRecaptchaToken } from './recaptcha.js';

export const PUBLIC_PREAUTH_COOKIE = 'advpro_public_preauth';
const maxAge = 15 * 60;
const secret = () => process.env.DEVICE_BINDING_SECRET;
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const sign = value => createHmac('sha256', secret()).update(value).digest('base64url');
const clientIp = request => String(request.headers?.['x-forwarded-for'] || request.headers?.['x-real-ip'] || '').split(',')[0].trim();
const tokenFromRequest = request => String(request.headers?.cookie || '').split(';').map(value => value.trim())
  .find(value => value.startsWith(PUBLIC_PREAUTH_COOKIE + '='))?.slice(PUBLIC_PREAUTH_COOKIE.length + 1);

export function validRecaptchaPreauth(request) {
  if (!secret() || requestHost(request) === 'waleed.advpro.app') return false;
  const token = decodeURIComponent(tokenFromRequest(request) || '');
  try {
    const [payload, supplied] = token.split('.');
    if (!payload || !supplied) return false;
    const expected = sign(payload);
    if (supplied.length !== expected.length || !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) return false;
    const value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return value.v === 2 && value.scope === 'advpro-public' && Number(value.exp) > Math.floor(Date.now() / 1000)
      && /^[a-f0-9]{24}$/.test(value.nonce || '');
  } catch {
    return false;
  }
}

export async function requireRecaptchaOrPreauth(request, response) {
  if (String(request.body?.website || '').trim()) {
    response.status(400).json({ code: 'AUTOMATION_REJECTED', message: 'تعذر إكمال الطلب.' });
    return false;
  }
  // Keep the public rate limits available while a site is being configured.
  // Once both keys exist, verify each first lookup with Google or the short-lived cookie.
  if (!process.env.RECAPTCHA_SECRET_KEY || !process.env.NEXT_PUBLIC_RECAPTCHA_SITE_KEY) return true;
  return validRecaptchaPreauth(request) || requireRecaptcha(request, response);
}

export async function handleRecaptchaPreauth(request, response) {
  response.setHeader('Cache-Control', 'private, no-store');
  const host = requestHost(request);
  if (!isOfficialHost(host) || host === 'waleed.advpro.app') return response.status(403).json({ message: 'طلب غير مسموح.' });
  if (request.method === 'GET') return response.status(200).json({ preauthorized: validRecaptchaPreauth(request), expiresIn: maxAge });
  if (request.method !== 'POST') return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
  if (String(request.body?.website || '').trim()) return response.status(400).json({ code: 'AUTOMATION_REJECTED', message: 'تعذر إكمال الطلب.' });
  if (!secret()) return response.status(503).json({ message: 'تعذر تجهيز الجلسة الآمنة مؤقتًا.' });
  const token = request.body?.recaptchaToken || request.body?.['g-recaptcha-response']
    || request.headers?.['x-recaptcha-token'] || request.headers?.['g-recaptcha-response'];
  const verified = await verifyRecaptchaToken({ token, remoteIp: clientIp(request), expectedHostnames: [host] });
  if (!verified.ok || verified.bypassed || verified.unavailable) {
    return response.status(verified.unavailable ? 503 : 403).json({ code: verified.code || 'RECAPTCHA_REJECTED', message: 'تعذر اعتماد الجلسة الآمنة.' });
  }
  const now = Math.floor(Date.now() / 1000);
  const payload = encode({ v: 2, scope: 'advpro-public', iat: now, exp: now + maxAge, nonce: randomBytes(12).toString('hex') });
  response.setHeader('Set-Cookie', `${PUBLIC_PREAUTH_COOKIE}=${encodeURIComponent(payload + '.' + sign(payload))}; Path=/; Domain=.advpro.app; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`);
  return response.status(200).json({ ok: true, expiresIn: maxAge });
}
