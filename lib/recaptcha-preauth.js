import { isOfficialHost, requestHost } from './host-routing.js';

// The legacy route stays available to older clients; protection is silent.
export async function requireRecaptchaOrPreauth(request, response) {
  if (!isOfficialHost(requestHost(request)) || requestHost(request) === 'waleed.advpro.app') {
    response.status(403).json({ code:'ORIGIN_FORBIDDEN', message:'طلب غير مسموح.' });
    return false;
  }
  if (String(request.body?.website || '').trim()) {
    response.status(429).setHeader('Retry-After','60').json({ code:'RATE_LIMITED', message:'طلبات كثيرة، حاول بعد دقيقة.' });
    return false;
  }
  return true;
}

export async function handleRecaptchaPreauth(request, response) {
  response.setHeader('Cache-Control', 'private, no-store');
  if (!isOfficialHost(requestHost(request)) || requestHost(request) === 'waleed.advpro.app') return response.status(403).json({ code:'ORIGIN_FORBIDDEN' });
  if (!['GET','POST'].includes(request.method)) return response.status(405).json({ code:'METHOD_NOT_ALLOWED' });
  if (request.method === 'POST' && !await requireRecaptchaOrPreauth(request, response)) return;
  return response.status(200).json({ ok:true, preauthorized:true });
}
