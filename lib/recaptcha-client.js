(() => {
  const siteKey = document.querySelector('meta[name="recaptcha-site-key"]')?.content || '';
  if (!siteKey || window.__advancedProRecaptcha) return;
  window.__advancedProRecaptcha = true;
  const originalFetch = window.fetch.bind(window), records = new Map();
  const selectors = '#singleOrderLookup,#premiumLookup,#lookupForm,#accessForm,#orderForm,#login-form,#login';
  let widgetId = null, loading, resolveToken, rejectToken, lastScope;
  let requestQueue = Promise.resolve();
  const unavailable = () => new Error('تعذر الاتصال بخدمة التحقق الأمني. حاول مجددًا.');
  function loadRecaptcha() {
    if (typeof window.grecaptcha?.render === 'function') return Promise.resolve();
    if (loading) return loading;
    loading = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      const finish = error => {
        clearTimeout(timer);
        if (error) { script.remove(); reject(error); }
        else resolve();
      };
      const timer = setTimeout(() => finish(unavailable()), 10000);
      window.onAdvancedProRecaptchaLoad = () => finish();
      script.onerror = () => finish(unavailable());
      script.async = true;
      script.src = 'https://www.google.com/recaptcha/api.js?onload=onAdvancedProRecaptchaLoad&render=explicit&hl=ar';
      document.head.appendChild(script);
    }).finally(() => { loading = null; });
    return loading;
  }
  const style = document.createElement('style');
  style.textContent = '.ap-honeypot{position:absolute!important;inset:0 auto auto 0!important;width:1px!important;height:1px!important;padding:0!important;margin:0!important;border:0!important;overflow:hidden!important;clip-path:inset(50%)!important;opacity:0!important;pointer-events:none!important}.ap-recaptcha-slot{position:absolute!important;width:0!important;height:0!important;overflow:visible!important}';
  document.head.appendChild(style);
  const visible = el => el?.isConnected && !el.hidden && !el.closest('[hidden]') && el.getClientRects().length > 0;
  const sensitive = (url, options = {}) => {
    if (String(options.method || 'GET').toUpperCase() !== 'POST') return false;
    const target = new URL(url, location.href);
    if (target.origin !== location.origin) return false;
    const path = target.pathname;
    let hubCredentials = false;
    if (path === '/api/public/customer/hub' && typeof options.body === 'string') {
      try {
        const body = JSON.parse(options.body);
        hubCredentials = ['phone', 'customer_phone', 'order_number'].some(key => Object.hasOwn(body || {}, key));
      } catch {}
    }
    return path === '/api/admin/login' || path === '/api/public/orders/lookup' || path === '/api/public/warranty/lookup'
      || /^\/api\/public\/(?:chatgpt|crunchyroll)\/(?:access|lookup)$/.test(path)
      || (path === '/api/public/customer/hub' && hubCredentials);
  };
  const detailsVisible = () => document.documentElement?.dataset?.orderProgress === 'details'
    || document.body?.classList?.contains('order-details-open')
    || Boolean(document.querySelector('.order-portal.order-details'));
  const renderBadge = () => {
    if (detailsVisible()) {
      if (widgetId !== null) reset();
      document.getElementById('advanced-pro-recaptcha')?.remove();
      widgetId = null;
      return;
    }
    if (widgetId !== null && !document.getElementById('advanced-pro-recaptcha')) widgetId = null;
    if (widgetId !== null || typeof window.grecaptcha?.render !== 'function' || !document.body) return;
    const record = [...records.values()].find(item => visible(item.scope));
    if (!record) return;
    const slot = document.createElement('div');
    slot.id = 'advanced-pro-recaptcha';
    slot.className = 'ap-recaptcha-slot';
    document.body.appendChild(slot);
    try {
      widgetId = window.grecaptcha.render(slot, {
        sitekey: siteKey, size: 'invisible', badge: 'bottomright', hl: 'ar',
        callback: value => resolveToken?.(value),
        'expired-callback': () => rejectToken?.(new Error('انتهت صلاحية التحقق. أرسل الطلب مجددًا.')),
        'error-callback': () => rejectToken?.(unavailable()),
      });
    } catch (error) { slot.remove(); console.error('reCAPTCHA badge could not be rendered:', error); }
  };
  const execute = async signal => {
    await loadRecaptcha();
    if (signal?.aborted) throw new Error('انتهت مهلة الاستعلام. أعد المحاولة.');
    renderBadge();
    if (widgetId === null) return Promise.reject(new Error('تعذر تجهيز التحقق الأمني. حدّث الصفحة وحاول مجددًا.'));
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (value, error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        error ? reject(error) : resolve(value);
      };
      const onAbort = () => finish(null, new Error('انتهت مهلة الاستعلام. أعد المحاولة.'));
      const timer = setTimeout(() => finish(null, new Error('لم يظهر التحقق الأمني أو تأخر إكماله. أعد المحاولة، وإذا تكرر افتح البوابة في المتصفح الرئيسي.')), 30000);
      const complete = value => {
        if (typeof value !== 'string' || !value.trim()) return;
        finish(value);
      };
      const fail = error => finish(null, error);
      resolveToken = complete;
      rejectToken = fail;
      signal?.addEventListener('abort', onAbort, { once:true });
      try {
        Promise.resolve(window.grecaptcha.execute(widgetId)).then(complete, () => fail(unavailable()));
      } catch { fail(unavailable()); }
    }).finally(() => { resolveToken = rejectToken = null; });
  };
  const reset = () => { if (widgetId !== null) try { window.grecaptcha.reset(widgetId); } catch {} };
  const mount = scope => {
    if (records.has(scope) || !visible(scope) || (scope.id === 'login' && scope.querySelector('#login-form'))) return;
    const control = scope.querySelector('#signIn,[type="submit"],button:not([type="button"])');
    if (!control?.parentNode) return;
    const admin = location.hostname === 'waleed.advpro.app' || scope.id === 'login';
    let honeypot = null;
    if (!admin) {
      control.insertAdjacentHTML('beforebegin', '<label class="ap-honeypot" aria-hidden="true">اترك هذا الحقل فارغًا<input name="website" type="text" tabindex="-1" autocomplete="off" aria-hidden="true"></label>');
      honeypot = scope.querySelector('input[name="website"]');
    }
    const record = { scope, control, admin, honeypot };
    records.set(scope, record);
    control.addEventListener('click', () => { lastScope = scope; }, true);
    scope.addEventListener('submit', () => { lastScope = scope; }, true);
  };
  const scan = () => {
    document.querySelectorAll(selectors).forEach(mount);
    renderBadge();
    if (!detailsVisible() && [...records.values()].some(record => visible(record.scope)))
      void loadRecaptcha().then(renderBadge).catch(() => {});
  };
  const recordFor = () => {
    if (lastScope && records.has(lastScope) && visible(lastScope)) return records.get(lastScope);
    const active = document.activeElement?.closest?.(selectors);
    return records.get(active) || [...records.values()].find(record => visible(record.scope));
  };
  window.fetch = (url, options = {}) => {
    if (!sensitive(url, options)) return originalFetch(url, options);
    scan(); const record = recordFor();
    if (!record) return Promise.reject(new Error('تعذر تجهيز التحقق الأمني. حدّث الصفحة وحاول مجددًا.'));
    const request = requestQueue.then(() => protectedFetch(url, options, record));
    requestQueue = request.catch(() => {});
    return request;
  };
  async function protectedFetch(url, options, record) {
    try {
      const captchaToken = await execute(options.signal);
      const next = { ...options, headers: new Headers(options.headers || {}), signal: options.signal || AbortSignal.timeout(20000) };
      next.headers.set('x-recaptcha-token', captchaToken);
      if (/application\/json/i.test(next.headers.get('content-type') || '') && typeof next.body === 'string') {
        try { const body = JSON.parse(next.body); next.body = JSON.stringify({ ...body, website: record.honeypot?.value || '', recaptchaToken: captchaToken }); } catch {}
      }
      let response;
      try { response = await originalFetch(url, next); }
      catch (error) { if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new Error('استغرق تحميل الطلب وقتًا أطول من المعتاد. حاول مجددًا.'); throw error; }
      return response;
    } finally { reset(); lastScope = null; }
  }
  const init = () => {
    scan();
    new MutationObserver(scan).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'class', 'style'] });
    window.addEventListener('pageshow', event => {
      if (event.persisted && !resolveToken) reset();
      scan();
    });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true }); else init();
})();
