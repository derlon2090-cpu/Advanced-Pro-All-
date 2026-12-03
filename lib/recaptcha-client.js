(() => {
  const siteKey = document.querySelector('meta[name="recaptcha-site-key"]')?.content || '';
  if (!siteKey || window.__advancedProRecaptcha) return;
  window.__advancedProRecaptcha = true;
  const originalFetch = window.fetch.bind(window), records = new Map();
  const selectors = '#singleOrderLookup,#premiumLookup,#lookupForm,#accessForm,#orderForm,#login-form,#login';
  let widgetId = null, renderFailed = false, token = '', pending = null, resolveToken, rejectToken, lastScope;
  const style = document.createElement('style');
  style.textContent = '.ap-honeypot{position:absolute!important;inset:0 auto auto 0!important;width:1px!important;height:1px!important;padding:0!important;margin:0!important;border:0!important;overflow:hidden!important;clip-path:inset(50%)!important;opacity:0!important;pointer-events:none!important}.ap-recaptcha-slot{grid-column:1/-1;display:flex;justify-content:center;width:100%;min-height:78px;margin:12px auto 4px}.ap-recaptcha-slot:empty{display:none}@media(max-width:380px){.ap-recaptcha-slot>div{transform:scale(.88);transform-origin:center top;margin-bottom:-9px}}';
  document.head.appendChild(style);
  const visible = el => el?.isConnected && !el.hidden && !el.closest('[hidden]') && el.getClientRects().length > 0;
  const sensitive = (url, options = {}) => {
    if (String(options.method || 'GET').toUpperCase() !== 'POST') return false;
    const path = new URL(url, location.href).pathname, headers = new Headers(options.headers || {});
    let hubCredentials = false;
    if (path === '/api/public/customer/hub' && typeof options.body === 'string') {
      try { const body = JSON.parse(options.body); hubCredentials = Boolean(body.phone || body.customer_phone || body.order_number); } catch {}
    }
    return path === '/api/admin/login' || path === '/api/public/orders/lookup' || path === '/api/public/warranty/lookup'
      || /^\/api\/public\/(?:chatgpt|crunchyroll)\/(?:access|lookup)$/.test(path)
      || (path === '/api/public/customer/hub' && hubCredentials && !/^Bearer\s+\S+/i.test(headers.get('authorization') || ''));
  };
  const renderBadge = () => {
    if (widgetId !== null || renderFailed || typeof window.grecaptcha?.render !== 'function' || !document.body) return;
    const record = [...records.values()].find(item => visible(item.scope));
    if (!record) return;
    const slot = document.createElement('div');
    slot.id = 'advanced-pro-recaptcha';
    slot.className = 'ap-recaptcha-slot';
    record.control.insertAdjacentElement('beforebegin', slot);
    try {
      widgetId = window.grecaptcha.render(slot, {
        sitekey: siteKey, size: record.admin ? 'invisible' : 'normal', ...(record.admin && { badge: 'bottomright' }), hl: 'ar',
        callback: value => { token = value; resolveToken?.(value); resolveToken = rejectToken = null; },
        'expired-callback': () => { token = ''; },
        'error-callback': () => { token = ''; rejectToken?.(new Error('تعذر تشغيل التحقق الأمني. حاول مجددًا.')); resolveToken = rejectToken = null; },
      });
    } catch (error) { renderFailed = true; slot.remove(); console.error('reCAPTCHA badge could not be rendered:', error); }
  };
  const execute = admin => {
    if (token) return Promise.resolve(token);
    if (pending) return pending;
    renderBadge();
    if (widgetId === null) return Promise.reject(new Error('تعذر تجهيز التحقق الأمني. حدّث الصفحة وحاول مجددًا.'));
    if (!admin) return Promise.reject(new Error('أكمل التحقق البشري ثم حاول مجددًا.'));
    pending = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { reset(); reject(new Error('انتهت مهلة التحقق الأمني. حدّث الصفحة وحاول مجددًا.')); }, 15000);
      resolveToken = value => { clearTimeout(timer); resolve(value); };
      rejectToken = error => { clearTimeout(timer); reject(error); };
      try { Promise.resolve(window.grecaptcha.execute(widgetId))?.catch?.(rejectToken); }
      catch { rejectToken(new Error('تعذر تجهيز التحقق الأمني. حدّث الصفحة وحاول مجددًا.')); }
    }).finally(() => { pending = null; resolveToken = rejectToken = null; });
    return pending;
  };
  const reset = () => { token = ''; if (widgetId !== null) try { window.grecaptcha.reset(widgetId); } catch {} };
  const mount = scope => {
    if (records.has(scope) || !visible(scope) || (scope.id === 'login' && scope.querySelector('#login-form'))) return;
    const control = scope.querySelector('#signIn,[type="submit"],button:not([type="button"])');
    if (!control?.parentNode) return;
    const admin = location.hostname === 'waleed.advpro.app' || scope.id === 'login';
    let honeypot = null;
    if (!admin) {
      control.insertAdjacentHTML('beforebegin', '<label class="ap-honeypot" aria-hidden="true">اترك هذا الحقل فارغًا<input name="website" tabindex="-1" autocomplete="off"></label>');
      honeypot = scope.querySelector('input[name="website"]');
    }
    const record = { scope, control, admin, honeypot };
    records.set(scope, record);
    control.addEventListener('click', () => { lastScope = scope; }, true);
    scope.addEventListener('submit', () => { lastScope = scope; }, true);
  };
  const scan = () => { document.querySelectorAll(selectors).forEach(mount); renderBadge(); };
  const recordFor = () => {
    if (lastScope && records.has(lastScope) && visible(lastScope)) return records.get(lastScope);
    const active = document.activeElement?.closest?.(selectors);
    return records.get(active) || [...records.values()].find(record => visible(record.scope));
  };
  window.fetch = async (url, options = {}) => {
    if (!sensitive(url, options)) return originalFetch(url, options);
    scan(); const record = recordFor();
    if (!record) throw new Error('تعذر تجهيز التحقق الأمني. حدّث الصفحة وحاول مجددًا.');
    try {
      const captchaToken = await execute(record.admin);
      const next = { ...options, headers: new Headers(options.headers || {}), signal: options.signal || AbortSignal.timeout(20000) };
      if (record.admin) next.headers.set('x-recaptcha-token', captchaToken);
      if (/application\/json/i.test(next.headers.get('content-type') || '') && typeof next.body === 'string') {
        try { const body = JSON.parse(next.body); next.body = JSON.stringify({ ...body, website: record.honeypot?.value || '', recaptchaToken: captchaToken }); } catch {}
      }
      let response;
      try { response = await originalFetch(url, next); }
      catch (error) { if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new Error('استغرق تحميل الطلب وقتًا أطول من المعتاد. حاول مجددًا.'); throw error; }
      return response;
    } finally { reset(); lastScope = null; }
  };
  window.onAdvancedProRecaptchaLoad = renderBadge;
  const init = async () => {
    scan();
    new MutationObserver(scan).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'class', 'style'] });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true }); else init();
})();
