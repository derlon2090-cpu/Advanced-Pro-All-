import { requestHost, isOfficialHost } from './host-routing.js';

const endpoint = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
let warnedMissingSecret = false;
const clientIp = request => String(request.headers?.['x-forwarded-for'] || request.headers?.['x-real-ip'] || '').split(',')[0].trim();

async function auditAvailabilityFailure(reason, expectedHostnames) {
  const url = String(process.env.SUPABASE_URL || '');
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '');
  if (!url || !key) {
    console.warn('Turnstile availability audit could not be persisted:', reason);
    return;
  }
  await fetch(`${url}/rest/v1/audit_logs`, {
    method: 'POST',
    headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      actor_type: 'system',
      action: 'turnstile_availability_bypass',
      entity_type: 'security',
      entity_id: expectedHostnames[0] || null,
      metadata: { reason, expected_hostnames: expectedHostnames },
    }),
    signal: AbortSignal.timeout(3000),
  }).catch(() => null);
}

async function unavailableResult(production, reason, expectedHostnames) {
  if (!production) return { ok: false, code: 'TURNSTILE_UNAVAILABLE' };
  await auditAvailabilityFailure(reason, expectedHostnames);
  return { ok: true, bypassed: true, unavailable: true };
}

export async function verifyTurnstileToken({ token, remoteIp, expectedHostnames = [] }) {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  const production = process.env.VERCEL_ENV === 'production' || process.env.NODE_ENV === 'production';
  if (!secret) {
    if (production) return { ok: false, code: 'TURNSTILE_NOT_CONFIGURED' };
    if (!warnedMissingSecret) console.warn('Turnstile bypassed outside production: TURNSTILE_SECRET_KEY is not configured.');
    warnedMissingSecret = true;
    return { ok: true, bypassed: true };
  }
  if (!token || typeof token !== 'string' || token.length > 4096) return { ok: false, code: 'TURNSTILE_REQUIRED' };
  try {
    const body = new URLSearchParams({ secret, response: token });
    if (remoteIp) body.set('remoteip', remoteIp);
    const result = await fetch(endpoint, { method: 'POST', body, signal: AbortSignal.timeout(5000) });
    if (!result.ok) return unavailableResult(production, `http_${result.status}`, expectedHostnames);
    const verification = await result.json();
    const hostname = String(verification.hostname || '').toLowerCase();
    const allowed = expectedHostnames.map(value => String(value).toLowerCase()).filter(Boolean);
    const projectHostname = hostname === 'advpro.app' || hostname.endsWith('.advpro.app');
    const expectedHostname = allowed.length === 0 || allowed.includes(hostname);
    return verification.success === true && projectHostname && expectedHostname
      ? { ok: true, hostname }
      : { ok: false, code: 'TURNSTILE_REJECTED' };
  } catch (error) {
    return unavailableResult(production, error?.name === 'TimeoutError' ? 'timeout' : 'network_error', expectedHostnames);
  }
}

export async function requireTurnstile(request, response) {
  const production = process.env.VERCEL_ENV === 'production' || process.env.NODE_ENV === 'production';
  if (!process.env.TURNSTILE_SECRET_KEY && !production) {
    if (!warnedMissingSecret) console.warn('Turnstile bypassed outside production: TURNSTILE_SECRET_KEY is not configured.');
    warnedMissingSecret = true;
    return true;
  }
  const host = requestHost(request);
  if (!isOfficialHost(host)) return response.status(403).json({ message: 'طلب غير مسموح.' });
  const token = request.body?.turnstileToken || request.body?.['cf-turnstile-response'] || request.body?.token
    || request.headers?.['cf-turnstile-response'] || request.headers?.['x-turnstile-token'];
  const result = await verifyTurnstileToken({ token, remoteIp: clientIp(request), expectedHostnames: [host] });
  if (result.ok) return true;
  const unavailable = result.code === 'TURNSTILE_UNAVAILABLE' || result.code === 'TURNSTILE_NOT_CONFIGURED';
  response.status(unavailable ? 503 : 403).json({
    code: result.code,
    message: unavailable ? 'تعذر تشغيل الحماية الأمنية مؤقتًا. حاول بعد قليل.' : 'تعذر التحقق من المتصفح. حدّث الصفحة وحاول مجددًا.',
  });
  return false;
}
