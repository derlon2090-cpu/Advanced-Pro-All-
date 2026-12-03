import { requestHost, isOfficialHost } from './host-routing.js';

const endpoint = 'https://www.google.com/recaptcha/api/siteverify';
let warnedMissingSecret = false;
const clientIp = request => String(request.headers?.['x-forwarded-for'] || request.headers?.['x-real-ip'] || '').split(',')[0].trim();

export async function verifyRecaptchaToken({ token, remoteIp, expectedHostnames = [] }) {
  const secret = process.env.RECAPTCHA_SECRET_KEY;
  const production = process.env.VERCEL_ENV === 'production' || process.env.NODE_ENV === 'production';
  if (!secret) {
    if (production) return { ok: false, code: 'RECAPTCHA_NOT_CONFIGURED' };
    if (!warnedMissingSecret) console.warn('reCAPTCHA bypassed outside production: RECAPTCHA_SECRET_KEY is not configured.');
    warnedMissingSecret = true;
    return { ok: true, bypassed: true };
  }
  if (!token || typeof token !== 'string' || token.length > 4096) return { ok: false, code: 'RECAPTCHA_REQUIRED' };
  try {
    const body = new URLSearchParams({ secret, response: token });
    if (remoteIp) body.set('remoteip', remoteIp);
    const result = await fetch(endpoint, { method: 'POST', body, signal: AbortSignal.timeout(5000) });
    if (!result.ok) return { ok: false, unavailable: true, code: 'RECAPTCHA_UNAVAILABLE' };
    const verification = await result.json();
    const hostname = String(verification.hostname || '').toLowerCase().replace(/\.$/, '');
    const allowed = expectedHostnames.map(value => String(value).toLowerCase()).filter(Boolean);
    const projectHostname = hostname === 'advpro.app' || hostname.endsWith('.advpro.app');
    const expectedHostname = allowed.length === 0 || allowed.includes(hostname);
    return verification.success === true && projectHostname && expectedHostname
      ? { ok: true, hostname }
      : { ok: false, code: 'RECAPTCHA_REJECTED', errors: verification['error-codes'] || [] };
  } catch (error) {
    return { ok: false, unavailable: true, code: 'RECAPTCHA_UNAVAILABLE', reason: error?.name === 'TimeoutError' ? 'timeout' : 'network_error' };
  }
}

export async function requireRecaptcha(request, response) {
  const production = process.env.VERCEL_ENV === 'production' || process.env.NODE_ENV === 'production';
  if (!process.env.RECAPTCHA_SECRET_KEY && !production) return true;
  const host = requestHost(request);
  if (!isOfficialHost(host)) {
    response.status(403).json({ message: 'طلب غير مسموح.' });
    return false;
  }
  const token = request.body?.recaptchaToken || request.body?.['g-recaptcha-response'] || request.body?.token
    || request.headers?.['x-recaptcha-token'] || request.headers?.['g-recaptcha-response'];
  const result = await verifyRecaptchaToken({ token, remoteIp: clientIp(request), expectedHostnames: [host] });
  if (result.ok) return true;
  response.status(result.unavailable ? 503 : 403).json({
    code: result.code,
    message: result.unavailable ? 'تعذر تشغيل الحماية الأمنية مؤقتًا. حاول بعد قليل.' : 'أكمل التحقق البشري ثم حاول مجددًا.',
  });
  return false;
}
