import { isOfficialHost, requestHost } from './host-routing.js';

export function requireLookupHoneypot(request, response) {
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
