(() => {
  const siteKey = document.querySelector('meta[name="turnstile-site-key"]')?.content || '';
  if (!siteKey || window.__advancedProTurnstile) return;
  window.__advancedProTurnstile = true;

  const SCRIPT_ID = 'advanced-pro-turnstile-api';
  const RECOVERY_MS = 8000;
  const TOKEN_REFRESH_MS = 240000;
  const TOKEN_WAIT_MS = 45000;
  const originalFetch = window.fetch.bind(window);
  const records = new Map();
  let lastScope = null;
  let started = false;

  const sensitive = (url, options = {}) => {
    if (String(options.method || 'GET').toUpperCase() !== 'POST') return false;
    const path = new URL(url, location.href).pathname;
    return path === '/api/admin/login'
      || path === '/api/public/orders/lookup'
      || path === '/api/public/warranty/lookup'
      || path === '/api/public/verify-device'
      || /^\/api\/public\/(?:chatgpt|crunchyroll)\/(?:access|lookup|totp|code|start-reauth|select-device|swap-screen)$/.test(path)
      || /^\/api\/public\/track\/(?:[^/]+)\/(?:reminder-email|review|review-share)$/.test(path)
      || /^\/api\/public\/customer\/(?:hub|claim-referral|rate-order|redeem-points)$/.test(path)
      || path === '/api/public/track';
  };

  const style = document.createElement('style');
  style.textContent = `
    .turnstile-guard{display:block;grid-column:1/-1;box-sizing:border-box;width:100%;min-height:65px;margin:10px 0 12px;clear:both}
    .turnstile-guard-slot{display:block;width:100%;min-height:65px}
    .turnstile-guard-slot>div,.turnstile-guard-slot iframe{max-width:100%!important}
  `;
  document.head.appendChild(style);

  const scopeSelector = [
    '#singleOrderLookup', '#premiumLookup', '#lookupForm', '#accessForm', '#orderForm', '#seatForm', '#screenSwap',
    '#login-form', '#reminderEmailForm', '#reviewForm', '#login', '[data-quick-rating]',
    '#startReauth', '#confirmOfficialApp', '#featureAction', '[data-credential-unlock]',
    '#tiers button', '#review-orders button', '#referral-card button'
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

  const execute = record => {
    if (!record?.scope?.isConnected || record.widgetId == null) return;
    try { window.turnstile?.execute(record.widgetId); } catch {}
  };

  const armRecovery = record => {
    clearTimeout(record.recoveryTimer);
    record.recoveryTimer = setTimeout(() => {
      if (record.token || !record.scope.isConnected) return;
      if (record.recoveryCount === 0) {
        record.recoveryCount = 1;
        try { window.turnstile?.reset(record.widgetId); } catch {}
        execute(record);
      }
    }, RECOVERY_MS);
  };

  const reset = (record, fresh = true) => {
    record.token = '';
    if (fresh) record.recoveryCount = 0;
    try { window.turnstile?.reset(record.widgetId); } catch {}
    execute(record);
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
    root.innerHTML = '<div class="turnstile-guard-slot"></div>';
    const orderInput = scope.querySelector('#singleOrderNumber, #orderNumber, input[name="orderNumber"]');
    const orderField = orderInput?.closest('.order-input-wrap, .field-row, .field-shell') || orderInput;
    if (orderField) orderField.insertAdjacentElement('afterend', root);
    else control.parentNode.insertBefore(root, control);

    const record = {
      scope, root, slot: root.querySelector('.turnstile-guard-slot'),
      token: '', widgetId: null, recoveryCount: 0, recoveryTimer: null, refreshTimer: null, waiters: [], requestQueue: Promise.resolve()
    };
    records.set(scope, record);
    record.widgetId = window.turnstile.render(record.slot, {
      sitekey: siteKey,
      size: 'flexible',
      appearance: 'always',
      execution: 'execute',
      language: 'ar',
      theme: document.documentElement.dataset.turnstileTheme === 'light' ? 'light' : 'dark',
      callback(value) {
        record.token = value;
        clearTimeout(record.recoveryTimer);
        resolveWaiters(record, value);
      },
      'expired-callback'() { reset(record); },
      'timeout-callback'() { reset(record, false); },
      'error-callback'() {
        record.token = '';
        armRecovery(record);
      },
    });
    execute(record);
    armRecovery(record);
    record.refreshTimer = setInterval(() => reset(record), TOKEN_REFRESH_MS);
  };

  const cleanup = () => {
    for (const [scope, record] of records) {
      if (scope.isConnected && record.root.isConnected) continue;
      clearTimeout(record.recoveryTimer);
      clearInterval(record.refreshTimer);
      try { window.turnstile?.remove(record.widgetId); } catch {}
      records.delete(scope);
    }
  };

  const scan = () => {
    cleanup();
    document.querySelectorAll(scopeSelector).forEach(mount);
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
      execute(record);
      const recovery = setTimeout(() => {
        if (record.token || !record.waiters.includes(resolve)) return;
        reset(record);
      }, RECOVERY_MS);
      setTimeout(() => {
        clearTimeout(recovery);
        const index = record.waiters.indexOf(resolve);
        if (index !== -1) record.waiters.splice(index, 1);
        reject(new Error('تعذر تجديد التحقق الأمني تلقائيًا. انتظر ظهور علامة التحقق ثم حاول مجددًا.'));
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
    if (started || !window.turnstile) return;
    started = true;
    scan();
    new MutationObserver(scan).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'class', 'style'] });
  };

  const waitForApi = (attempt = 0) => {
    if (window.turnstile) return start();
    if (attempt < 100) setTimeout(() => waitForApi(attempt + 1), 100);
  };

  if (window.turnstile) start();
  else {
    const existing = document.getElementById(SCRIPT_ID) || document.querySelector('script[src^="https://challenges.cloudflare.com/turnstile/v0/api.js"]');
    if (existing) {
      existing.addEventListener('load', () => waitForApi(), { once: true });
      waitForApi();
    }
    else {
      const script = document.createElement('script');
      script.id = SCRIPT_ID;
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      script.async = true;
      script.defer = true;
      script.onload = () => waitForApi();
      document.head.appendChild(script);
    }
  }

  window.addEventListener('pagehide', () => {
    for (const record of records.values()) {
      clearTimeout(record.recoveryTimer);
      clearInterval(record.refreshTimer);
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
      record.token = '';
      const next = { ...options, headers: new Headers(options.headers || {}) };
      next.headers.set('x-turnstile-token', value);
      next.headers.set('cf-turnstile-response', value);
      const contentType = next.headers.get('content-type') || '';
      if (/application\/json/i.test(contentType) && typeof next.body === 'string') {
        try {
          const body = JSON.parse(next.body);
          next.body = JSON.stringify({ ...body, turnstileToken: value, 'cf-turnstile-response': value });
        } catch {}
      }
      return await originalFetch(url, next);
    } finally {
      reset(record);
      release();
    }
  };
})();
