import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isOfficialHost, requestHost } from './host-routing.js';
import { verifyRecaptchaToken } from './recaptcha.js';
import { trustedClientIp } from './shared-rate-limit.js';

export const PUBLIC_PREAUTH_COOKIE = 'advpro_public_preauth';
const maxAge = 15 * 60;
const secret = () => process.env.DEVICE_BINDING_SECRET;
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const sign = value => createHmac('sha256', secret()).update(value).digest('base64url');
const tokenFromRequest = request => String(request.headers?.cookie || '').split(';').map(value => value.trim())
  .find(value => value.startsWith(PUBLIC_PREAUTH_COOKIE + '='))?.slice(PUBLIC_PREAUTH_COOKIE.length + 1);

export function validRecaptchaPreauth(request) {
  if (!secret() || requestHost(request) === 'waleed.advpro.app') return false;
  try {
    const token = decodeURIComponent(tokenFromRequest(request) || '');
    const match = /^([A-Za-z0-9_-]{1,512})\.([A-Za-z0-9_-]{43})$/.exec(token);
    if (!match) return false;
    const [, payload, supplied] = match;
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
  const host = requestHost(request);
  if (!isOfficialHost(host) || host === 'waleed.advpro.app') {
    response.status(403).json({ message: 'طلب غير مسموح.' });
    return false;
  }
  if (validRecaptchaPreauth(request)) return true;
  if (!secret()) {
    response.status(503).json({ code: 'PREAUTH_NOT_CONFIGURED', message: 'تعذر تجهيز الجلسة الآمنة مؤقتًا.' });
    return false;
  }
  const token = request.body?.recaptchaToken || request.body?.['g-recaptcha-response']
    || request.headers?.['x-recaptcha-token'] || request.headers?.['g-recaptcha-response'];
  const verified = await verifyRecaptchaToken({ token, remoteIp: trustedClientIp(request), expectedHostnames: [host] });
  if (!verified.ok || verified.bypassed) {
    response.status(verified.unavailable || verified.code === 'RECAPTCHA_NOT_CONFIGURED' ? 503 : 403).json({
      code: verified.code || 'RECAPTCHA_REJECTED',
      message: verified.unavailable ? 'تعذر تشغيل التحقق مؤقتًا. حاول مجددًا.' : 'أكمل التحقق البشري ثم حاول مجددًا.',
    });
    return false;
  }
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    response.status(503).json({ code: 'PREAUTH_UNAVAILABLE', message: 'تعذر تجهيز الجلسة الآمنة مؤقتًا.' });
    return false;
  }
  const claim = await fetch(`${url}/rest/v1/recaptcha_token_claims?on_conflict=token_hash`, {
    method: 'POST',
    headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json', Prefer: 'resolution=ignore-duplicates,return=representation' },
    body: JSON.stringify({ token_hash: createHash('sha256').update(token).digest('hex') }),
    signal: AbortSignal.timeout(5000),
  }).catch(() => null);
  if (!claim?.ok) {
    response.status(503).json({ code: 'PREAUTH_UNAVAILABLE', message: 'تعذر تجهيز الجلسة الآمنة مؤقتًا.' });
    return false;
  }
  const inserted = await claim.json().catch(() => []);
  if (!Array.isArray(inserted) || inserted.length !== 1) {
    response.status(403).json({ code: 'RECAPTCHA_REPLAYED', message: 'انتهت صلاحية التحقق البشري. أعد المحاولة.' });
    return false;
  }
  const now = Math.floor(Date.now() / 1000);
  const payload = encode({ v: 2, scope: 'advpro-public', iat: now, exp: now + maxAge, nonce: randomBytes(12).toString('hex') });
  const cookie = `${PUBLIC_PREAUTH_COOKIE}=${encodeURIComponent(payload + '.' + sign(payload))}; Path=/; Domain=.advpro.app; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
  const prior = response.getHeader?.('Set-Cookie');
  response.setHeader('Set-Cookie', prior ? [...(Array.isArray(prior) ? prior : [prior]), cookie] : cookie);
  return true;
}

export async function handleRecaptchaPreauth(request, response) {
  response.setHeader('Cache-Control', 'private, no-store');
  const host = requestHost(request);
  if (!isOfficialHost(host) || host === 'waleed.advpro.app') return response.status(403).json({ message: 'طلب غير مسموح.' });
  if (request.method === 'GET') return response.status(200).json({ preauthorized: validRecaptchaPreauth(request), expiresIn: maxAge });
  if (request.method !== 'POST') return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
  if (!await requireRecaptchaOrPreauth(request, response)) return;
  return response.status(200).json({ ok: true, expiresIn: maxAge });
}
