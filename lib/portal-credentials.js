import { isAdministrativeOrderBlock } from './subscription-renewal-client.js';
import { bindingHeaders } from './device-bind-client.js';

export function watchPortalCredentials(token, { reauth = false, onCredentials, onExpired }) {
  let stopped = false, inFlight = false, lastRequest = 0;
  const refresh = async () => {
    if (stopped || document.hidden || inFlight || Date.now() - lastRequest < 3000) return;
    inFlight = true;
    lastRequest = Date.now();
    try {
      const headers = await bindingHeaders(token, reauth ? { 'x-reauth-window': '1' } : {});
      const response = await fetch('/api/public/track?view=credentials&token=' + encodeURIComponent(token), { headers, cache: 'no-store' });
      const data = await response.json();
      if (stopped) return;
      if (data.code === 'SUBSCRIPTION_EXPIRED' || isAdministrativeOrderBlock(data)) onExpired(data);
      else if (response.ok) onCredentials(data);
      else if (response.status === 403) onCredentials({});
    } catch {
      // A later visible refresh retries transient connectivity failures.
    } finally {
      inFlight = false;
    }
  };
  const timer = setInterval(refresh, 15000);
  document.addEventListener('visibilitychange', refresh);
  return () => {
    stopped = true;
    clearInterval(timer);
    document.removeEventListener('visibilitychange', refresh);
  };
}
