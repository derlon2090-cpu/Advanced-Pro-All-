(() => {
  const siteKey = document.querySelector('meta[name="turnstile-site-key"]')?.content || '';
  if (!siteKey) return;
  const originalFetch = window.fetch.bind(window);
  const sensitive = (url, options = {}) => {
    if (String(options.method || 'GET').toUpperCase() !== 'POST') return false;
    const path = new URL(url, location.href).pathname;
    return path === '/api/admin/login' || path === '/api/public/orders/lookup' || path === '/api/public/verify-device'
      || /^\/api\/public\/(?:chatgpt|crunchyroll)\/(?:lookup|totp|code|start-reauth|select-device|swap-screen)$/.test(path)
      || /^\/api\/public\/track\/(?:[^/]+)\/(?:reminder-email|review|review-share)$/.test(path)
      || /^\/api\/public\/customer\/(?:claim-referral|rate-order|redeem-points)$/.test(path)
      || path === '/api/public/track';
  };
  let token = '', widgetId = null, readyResolve;
  let ready = new Promise(resolve => { readyResolve = resolve; });
  const mount = () => {
    const parent = document.querySelector('#singleOrderLookup, #login form, #login, #lookupForm, #login-form, body');
    const node = document.createElement('div');
    node.className = 'turnstile-guard';
    node.setAttribute('aria-label', 'تحقق أمني');
    parent.appendChild(node);
    widgetId = window.turnstile.render(node, {
      sitekey: siteKey, language: 'ar', theme: 'auto', appearance: 'interaction-only',
      callback(value) { token = value; readyResolve(value); },
      'expired-callback'() { reset(); }, 'error-callback'() { token = ''; },
    });
  };
  const reset = () => {
    token = ''; ready = new Promise(resolve => { readyResolve = resolve; });
    if (widgetId !== null && window.turnstile) window.turnstile.reset(widgetId);
  };
  const load = document.createElement('script');
  load.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
  load.async = true; load.defer = true; load.onload = mount;
  document.head.appendChild(load);
  setInterval(reset, 240000);
  window.fetch = async (url, options = {}) => {
    if (!sensitive(url, options)) return originalFetch(url, options);
    const value = token || await Promise.race([ready, new Promise((_, reject) => setTimeout(() => reject(new Error('تعذر تجهيز التحقق الأمني. حدّث الصفحة وحاول مجددًا.')), 8000))]);
    const next = { ...options, headers: new Headers(options.headers || {}) };
    next.headers.set('x-turnstile-token', value);
    try { return await originalFetch(url, next); } finally { reset(); }
  };
})();
