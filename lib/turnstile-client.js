(() => {
  const siteKey = document.querySelector('meta[name="turnstile-site-key"]')?.content || '';
  if (!siteKey || window.__advancedProTurnstile) return;
  window.__advancedProTurnstile = true;

  const SCRIPT_ID = 'advanced-pro-turnstile-api';
  const RECOVERY_MS = 5000;
  const TOKEN_WAIT_MS = 5000;
  const PREAUTHORIZED = '__advanced_pro_preauthorized__';
  const originalFetch = window.fetch.bind(window);
  const records = new Map();
  let lastScope = null;
  let started = false;

  const sensitive = (url, options = {}) => {
    if (String(options.method || 'GET').toUpperCase() !== 'POST') return false;
    const path = new URL(url, location.href).pathname;
    const headers = new Headers(options.headers || {});
    return path === '/api/admin/login'
      || path === '/api/public/orders/lookup'
      || path === '/api/public/warranty/lookup'
      || /^\/api\/public\/(?:chatgpt|crunchyroll)\/(?:access|lookup)$/.test(path)
      || (path === '/api/public/customer/hub' && !/^Bearer\s+\S+/i.test(headers.get('authorization') || ''));
  };

  const style = document.createElement('style');
  style.textContent = `
    .turnstile-guard{position:relative;display:block;grid-column:1/-1;box-sizing:border-box;width:100%;min-height:65px;margin:10px 0 12px;clear:both}
    .turnstile-guard-slot{display:block;width:100%;min-height:65px}
    .turnstile-guard-slot>div,.turnstile-guard-slot iframe{max-width:100%!important}
    .turnstile-status{position:absolute;inset:0;z-index:2;width:100%;min-height:65px;padding:0;border:0;display:flex;align-items:center;justify-content:center;gap:9px;color:#94a3b8;background:var(--panel,#0a1428);font:700 12px/1.4 Tahoma,Arial,sans-serif;direction:rtl;pointer-events:none}
    .turnstile-status[hidden]{display:none}
    .turnstile-status::before{content:'';width:14px;height:14px;box-sizing:border-box;border:2px solid #475569;border-top-color:#f97316;border-radius:50%;animation:turnstile-status-spin .75s linear infinite}
    .turnstile-status.is-stalled{color:#fdba74;pointer-events:auto;cursor:pointer}
    .turnstile-status.is-stalled::before{content:'↻';width:auto;height:auto;border:0;border-radius:0;color:#fb923c;font-size:18px;animation:none}
    @keyframes turnstile-status-spin{to{transform:rotate(360deg)}}
    @media(prefers-reduced-motion:reduce){.turnstile-status::before{animation-duration:1.8s}}
  `;
  document.head.appendChild(style);

  const scopeSelector = [
    '#singleOrderLookup', '#premiumLookup', '#lookupForm', '#accessForm', '#orderForm', '#login-form', '#login'
  ].join(',');

  const visible = element => {
    if (!element?.isConnected || element.hidden || element.closest('[hidden]')) return false;
    const box = element.getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  };

  const submitControl = scope => {
    if (scope.matches('button')) return scope;
    return scope.querySelector('#signIn, [type="submit"], button:not([type="button"])');
  };

  const resolveWaiters = (record, value) => {
    const waiters = record.waiters.splice(0);
    waiters.forEach(resolve => resolve(value));
  };

  const preauthorize = async (record, token) => {
    const official = location.hostname === 'advpro.app' || location.hostname.endsWith('.advpro.app');
    if (!official || location.hostname === 'waleed.advpro.app') return token;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);
    try {
      const response = await originalFetch('/api/public/pre-auth', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ turnstileToken: token }),
        signal: controller.signal
      });
      if (!response.ok) return null;
      record.preauthorized = true;
      return PREAUTHORIZED;
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
    }
  };

  const showLoading = record => {
    record.status.hidden = false;
    record.status.classList.remove('is-stalled');
    record.status.textContent = 'Cloudflare — جارٍ تجهيز التحقق الآمن…';
  };

  const showRetry = record => {
    clearTimeout(record.recoveryTimer);
    record.status.hidden = false;
    record.status.classList.add('is-stalled');
    record.status.textContent = 'إعادة محاولة التحقق ↻';
  };

  const armRecovery = record => {
    clearTimeout(record.recoveryTimer);
    record.recoveryTimer = setTimeout(() => {
      if (record.token || record.pendingToken || !record.scope.isConnected) return;
      if (record.recoveryCount === 0) {
        record.recoveryCount = 1;
        try { window.turnstile?.reset(record.widgetId); } catch {}
      }
      showRetry(record);
    }, RECOVERY_MS);
  };

  const retry = record => {
    record.token = '';
    record.pendingToken = '';
    record.preauthPromise = null;
    record.recoveryCount = 0;
    showLoading(record);
    if (window.turnstile && record.widgetId !== null) {
      try { window.turnstile.reset(record.widgetId); } catch {}
    } else if (window.turnstile) {
      render(record);
    } else {
      reloadApi();
    }
    armRecovery(record);
  };

  const reset = (record, fresh = true) => {
    if (record.preauthorized) return;
    record.token = '';
    record.pendingToken = '';
    record.preauthPromise = null;
    if (fresh) record.recoveryCount = 0;
    try { window.turnstile?.reset(record.widgetId); } catch {}
    armRecovery(record);
  };

  const render = record => {
    if (!window.turnstile || record.widgetId !== null || !record.scope.isConnected) return;
    try {
      record.widgetId = window.turnstile.render(record.slot, {
      sitekey: siteKey,
      size: 'flexible',
      appearance: 'always',
      language: 'ar',
      theme: document.documentElement.dataset.turnstileTheme === 'light' ? 'light' : 'dark',
      callback(value) {
        record.pendingToken = value;
        record.status.hidden = true;
        clearTimeout(record.recoveryTimer);
        record.preauthPromise = preauthorize(record, value).then(result => {
          if (!result) {
            record.pendingToken = '';
            try { window.turnstile?.reset(record.widgetId); } catch {}
            showRetry(record);
            return null;
          }
          record.token = result;
          record.pendingToken = '';
          resolveWaiters(record, result);
          return result;
        });
      },
      'expired-callback'() { if (!record.preauthorized) reset(record); },
      'timeout-callback'() { showRetry(record); },
      'error-callback'() {
        record.token = '';
        showRetry(record);
      },
      });
    } catch {
      record.widgetId = null;
      showRetry(record);
      return;
    }
    const revealWhenLoaded = () => {
      const frame = record.slot.querySelector('iframe');
      if (!frame) return false;
      frame.addEventListener('load', () => {
        clearTimeout(record.recoveryTimer);
        record.status.hidden = true;
      }, { once: true });
      return true;
    };
    if (!revealWhenLoaded()) {
      const observer = new MutationObserver(() => {
        if (revealWhenLoaded()) observer.disconnect();
      });
      observer.observe(record.slot, { childList: true, subtree: true });
    }
    armRecovery(record);
  };

  const mount = scope => {
    if (records.has(scope) || !visible(scope)) return;
    if (scope.id === 'login' && scope.querySelector('#login-form')) return;
    const control = submitControl(scope);
    if (!control?.parentNode) return;

    const root = document.createElement('div');
    root.className = 'turnstile-guard';
    root.setAttribute('aria-label', 'تحقق أمني عبر Cloudflare');
    root.innerHTML = '<div class="turnstile-guard-slot"></div><button class="turnstile-status" type="button">Cloudflare — جارٍ تجهيز التحقق الآمن…</button>';
    const orderInput = scope.querySelector('#singleOrderNumber, #orderNumber, input[name="orderNumber"]');
    const orderField = orderInput?.closest('.order-input-wrap, .field-row, .field-shell') || orderInput;
    if (orderField) orderField.insertAdjacentElement('afterend', root);
    else control.parentNode.insertBefore(root, control);

    const record = {
      scope, root, slot: root.querySelector('.turnstile-guard-slot'), status: root.querySelector('.turnstile-status'),
      token: '', pendingToken: '', preauthorized: false, preauthPromise: null,
      widgetId: null, recoveryCount: 0, recoveryTimer: null, waiters: [], requestQueue: Promise.resolve()
    };
    record.status.addEventListener('click', () => retry(record));
    records.set(scope, record);
    render(record);
  };

  const cleanup = () => {
    for (const [scope, record] of records) {
      if (scope.isConnected && record.root.isConnected) continue;
      clearTimeout(record.recoveryTimer);
      try { window.turnstile?.remove(record.widgetId); } catch {}
      records.delete(scope);
    }
  };

  const scan = () => {
    cleanup();
    document.querySelectorAll(scopeSelector).forEach(mount);
    records.forEach(render);
  };

  const recordFor = () => {
    if (lastScope && records.has(lastScope) && visible(lastScope)) return records.get(lastScope);
    const active = document.activeElement?.closest?.(scopeSelector);
    if (active && records.has(active)) return records.get(active);
    return [...records.values()].find(record => record.token && visible(record.scope))
      || [...records.values()].find(record => visible(record.scope));
  };

  const awaitToken = record => {
    if (record.token) return Promise.resolve(record.token);
    return new Promise((resolve, reject) => {
      record.waiters.push(resolve);
      setTimeout(() => {
        const index = record.waiters.indexOf(resolve);
        if (index !== -1) record.waiters.splice(index, 1);
        reject(new Error('لم يكتمل التحقق الأمني بعد. انتظر ظهور علامة التحقق ثم أعد المحاولة.'));
      }, TOKEN_WAIT_MS);
    });
  };

  const noteScope = event => {
    const scope = event.target?.closest?.(scopeSelector);
    if (scope && records.has(scope)) lastScope = scope;
  };
  document.addEventListener('pointerdown', noteScope, true);
  document.addEventListener('submit', noteScope, true);

  const start = () => {
    if (started) return;
    started = true;
    scan();
    new MutationObserver(scan).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'class', 'style'] });
  };

  const waitForApi = (attempt = 0) => {
    if (window.turnstile) return scan();
    if (attempt < 50) setTimeout(() => waitForApi(attempt + 1), 100);
    else records.forEach(showRetry);
  };

  function reloadApi() {
    document.getElementById(SCRIPT_ID)?.remove();
    const script = document.createElement('script');
    script.id = SCRIPT_ID;
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=onAdvancedProTurnstileLoad&retry=' + Date.now();
    script.async = true;
    script.defer = true;
    script.onload = () => waitForApi();
    script.onerror = () => records.forEach(showRetry);
    document.head.appendChild(script);
  }

  start();
  window.addEventListener('advanced-pro-turnstile-ready', scan);
  if (!window.turnstile) {
    const existing = document.getElementById(SCRIPT_ID) || document.querySelector('script[src^="https://challenges.cloudflare.com/turnstile/v0/api.js"]');
    if (existing) {
      existing.addEventListener('load', () => waitForApi(), { once: true });
      existing.addEventListener('error', () => records.forEach(showRetry), { once: true });
      waitForApi();
    }
    else reloadApi();
  }

  window.addEventListener('pagehide', () => {
    for (const record of records.values()) {
      clearTimeout(record.recoveryTimer);
      try { window.turnstile?.remove(record.widgetId); } catch {}
    }
  }, { once: true });

  window.fetch = async (url, options = {}) => {
    if (!sensitive(url, options)) return originalFetch(url, options);
    scan();
    const record = recordFor();
    if (!record) throw new Error('تعذر تجهيز مربع التحقق الأمني. حدّث الصفحة وحاول مجددًا.');
    const previous = record.requestQueue;
    let release;
    record.requestQueue = new Promise(resolve => { release = resolve; });
    await previous;
    try {
      const value = await awaitToken(record);
      if (value !== PREAUTHORIZED) record.token = '';
      const next = { ...options, headers: new Headers(options.headers || {}) };
      if (value !== PREAUTHORIZED) {
        next.headers.set('x-turnstile-token', value);
        next.headers.set('cf-turnstile-response', value);
      }
      const contentType = next.headers.get('content-type') || '';
      if (value !== PREAUTHORIZED && /application\/json/i.test(contentType) && typeof next.body === 'string') {
        try {
          const body = JSON.parse(next.body);
          next.body = JSON.stringify({ ...body, turnstileToken: value, 'cf-turnstile-response': value });
        } catch {}
      }
      const response = await originalFetch(url, next);
      if (!response.ok && !record.preauthorized) reset(record);
      return response;
    } catch (error) {
      if (!record.preauthorized) reset(record);
      throw error;
    } finally {
      release();
    }
  };
})();
