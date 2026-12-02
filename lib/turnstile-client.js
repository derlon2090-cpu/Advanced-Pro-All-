(() => {
  const siteKey = document.querySelector('meta[name="turnstile-site-key"]')?.content || '';
  if (!siteKey || window.__advancedProTurnstile) return;
  window.__advancedProTurnstile = true;

  const SCRIPT_ID = 'advanced-pro-turnstile-api';
  const RECOVERY_MS = 8000;
  const TOKEN_REFRESH_MS = 240000;
  const originalFetch = window.fetch.bind(window);
  const records = new Map();
  let lastScope = null;

  const sensitive = (url, options = {}) => {
    if (String(options.method || 'GET').toUpperCase() !== 'POST') return false;
    const path = new URL(url, location.href).pathname;
    return path === '/api/admin/login'
      || path === '/api/public/orders/lookup'
      || path === '/api/public/verify-device'
      || /^\/api\/public\/(?:chatgpt|crunchyroll)\/(?:access|lookup|totp|code|start-reauth|select-device|swap-screen)$/.test(path)
      || /^\/api\/public\/track\/(?:[^/]+)\/(?:reminder-email|review|review-share)$/.test(path)
      || /^\/api\/public\/customer\/(?:hub|claim-referral|rate-order|redeem-points)$/.test(path)
      || path === '/api/public/track';
  };

  const style = document.createElement('style');
  style.textContent = `
    .turnstile-guard{display:flex;flex-direction:column;align-items:center;gap:7px;box-sizing:border-box;width:min(300px,100%);margin:10px auto 9px;clear:both}
    .turnstile-guard-frame{position:relative;box-sizing:border-box;width:300px;max-width:100%;height:65px;overflow:hidden;border:1px solid #263956;border-radius:8px;background:linear-gradient(135deg,#0b172c,#0a1325);box-shadow:0 7px 20px #0206173d}
    .turnstile-guard-slot{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;width:300px;max-width:100%;height:65px}
    .turnstile-guard-loading{position:absolute;inset:0;z-index:2;display:flex;align-items:center;justify-content:center;gap:11px;padding:0 15px;color:#cbd5e1;background:linear-gradient(110deg,#0b172c,#0f1d36,#0b172c);background-size:220% 100%;font:700 12px/1.5 Tahoma,Arial,sans-serif;transition:opacity .18s ease,visibility .18s ease;animation:turnstile-sheen 2.2s linear infinite;pointer-events:none}
    .turnstile-guard-shield{display:grid;place-items:center;width:30px;height:30px;flex:0 0 30px;border:1px solid #38bdf844;border-radius:9px;color:#7dd3fc;background:#0c4a6e35;font-size:15px}
    .turnstile-guard-spinner{width:13px;height:13px;flex:0 0 13px;border:2px solid #475569;border-top-color:#38bdf8;border-radius:50%;animation:turnstile-spin .75s linear infinite}
    .turnstile-guard[data-widget-ready="true"] .turnstile-guard-loading{opacity:0;visibility:hidden}
    .turnstile-guard[data-retry="true"] .turnstile-guard-loading{color:#e2e8f0;background:#0b172c;animation:none}
    .turnstile-guard[data-retry="true"] .turnstile-guard-spinner{display:none}
    .turnstile-guard-retry{display:none;align-items:center;justify-content:center;border:1px solid #334b6d;border-radius:8px;padding:6px 10px;color:#dbeafe;background:#0b172c;font:700 11px Tahoma,Arial,sans-serif;cursor:pointer;box-shadow:0 4px 12px #02061730}
    .turnstile-guard[data-retry="true"] .turnstile-guard-retry{display:inline-flex}
    @keyframes turnstile-spin{to{transform:rotate(360deg)}}
    @keyframes turnstile-sheen{to{background-position:-220% 0}}
    @media(max-width:330px){.turnstile-guard{width:276px}.turnstile-guard-frame{width:300px;max-width:none;transform:scale(.92);transform-origin:center;margin:-3px 0}.turnstile-guard-slot{max-width:none}}
  `;
  document.head.appendChild(style);

  const scopeSelector = [
    '#singleOrderLookup', '#premiumLookup', '#lookupForm', '#accessForm', '#seatForm', '#screenSwap',
    '#login-form', '#reminderEmailForm', '#reviewForm', '#login', '[data-quick-rating]',
    '#startReauth', '#confirmOfficialApp', '#featureAction',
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

  const setStatus = (record, text, { verified = false, retry = false } = {}) => {
    record.root.dataset.verified = String(verified);
    record.root.dataset.retry = String(retry);
    record.status.textContent = text;
  };

  const markWidgetReady = record => {
    if (record.slot.querySelector('iframe')) record.root.dataset.widgetReady = 'true';
  };

  const resolveWaiters = (record, value) => {
    const waiters = record.waiters.splice(0);
    waiters.forEach(resolve => resolve(value));
  };

  const armRecovery = record => {
    clearTimeout(record.recoveryTimer);
    record.recoveryTimer = setTimeout(() => {
      if (record.token || !record.scope.isConnected) return;
      if (record.recoveryCount === 0) {
        record.recoveryCount = 1;
        setStatus(record, 'نعيد تهيئة التحقق تلقائيًا…');
        try { window.turnstile?.reset(record.widgetId); } catch {}
        armRecovery(record);
      } else {
        setStatus(record, 'تأخر التحقق. يمكنك إعادة المحاولة.', { retry: true });
      }
    }, RECOVERY_MS);
  };

  const reset = (record, fresh = true) => {
    record.token = '';
    if (fresh) record.recoveryCount = 0;
    setStatus(record, 'جارِ التحقق من المتصفح…');
    try { window.turnstile?.reset(record.widgetId); } catch {}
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
    root.innerHTML = '<div class="turnstile-guard-frame"><div class="turnstile-guard-slot"></div><div class="turnstile-guard-loading" role="status"><span class="turnstile-guard-shield">◆</span><span class="turnstile-guard-spinner" aria-hidden="true"></span><span class="turnstile-guard-status">جارِ تجهيز التحقق الآمن…</span></div></div><button class="turnstile-guard-retry" type="button">إعادة المحاولة ↻</button>';
    control.parentNode.insertBefore(root, control);

    const record = {
      scope, root, slot: root.querySelector('.turnstile-guard-slot'), status: root.querySelector('.turnstile-guard-status'),
      token: '', widgetId: null, recoveryCount: 0, recoveryTimer: null, refreshTimer: null, widgetObserver: null, waiters: []
    };
    records.set(scope, record);
    root.querySelector('.turnstile-guard-retry').onclick = () => reset(record);
    record.widgetObserver = new MutationObserver(() => markWidgetReady(record));
    record.widgetObserver.observe(record.slot, { childList: true, subtree: true });
    record.widgetId = window.turnstile.render(record.slot, {
      sitekey: siteKey,
      size: 'normal',
      appearance: 'always',
      language: 'ar',
      theme: document.documentElement.dataset.turnstileTheme === 'light' ? 'light' : 'dark',
      callback(value) {
        record.token = value;
        record.root.dataset.widgetReady = 'true';
        clearTimeout(record.recoveryTimer);
        setStatus(record, 'تم التحقق ✓', { verified: true });
        resolveWaiters(record, value);
      },
      'expired-callback'() { reset(record); },
      'timeout-callback'() { reset(record, false); },
      'error-callback'() {
        record.token = '';
        clearTimeout(record.recoveryTimer);
        setStatus(record, 'تعذر إكمال التحقق. أعد المحاولة.', { retry: true });
      },
    });
    armRecovery(record);
    record.refreshTimer = setInterval(() => reset(record), TOKEN_REFRESH_MS);
  };

  const cleanup = () => {
    for (const [scope, record] of records) {
      if (scope.isConnected && record.root.isConnected) continue;
      clearTimeout(record.recoveryTimer);
      clearInterval(record.refreshTimer);
      record.widgetObserver?.disconnect();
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
      setTimeout(() => {
        const index = record.waiters.indexOf(resolve);
        if (index !== -1) record.waiters.splice(index, 1);
        reject(new Error('لم يكتمل التحقق الأمني. اضغط «إعادة محاولة التحقق» ثم أعد الإرسال.'));
      }, RECOVERY_MS * 3);
    });
  };

  const noteScope = event => {
    const scope = event.target?.closest?.(scopeSelector);
    if (scope && records.has(scope)) lastScope = scope;
  };
  document.addEventListener('pointerdown', noteScope, true);
  document.addEventListener('submit', noteScope, true);

  const start = () => {
    scan();
    new MutationObserver(scan).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'class', 'style'] });
  };

  if (window.turnstile) start();
  else {
    const existing = document.getElementById(SCRIPT_ID) || document.querySelector('script[src^="https://challenges.cloudflare.com/turnstile/v0/api.js"]');
    if (existing) existing.addEventListener('load', start, { once: true });
    else {
      const script = document.createElement('script');
      script.id = SCRIPT_ID;
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      script.async = true;
      script.defer = true;
      script.onload = start;
      document.head.appendChild(script);
    }
  }

  window.addEventListener('pagehide', () => {
    for (const record of records.values()) {
      clearTimeout(record.recoveryTimer);
      clearInterval(record.refreshTimer);
      record.widgetObserver?.disconnect();
      try { window.turnstile?.remove(record.widgetId); } catch {}
    }
  }, { once: true });

  window.fetch = async (url, options = {}) => {
    if (!sensitive(url, options)) return originalFetch(url, options);
    scan();
    const record = recordFor();
    if (!record) throw new Error('تعذر تجهيز مربع التحقق الأمني. حدّث الصفحة وحاول مجددًا.');
    const value = await awaitToken(record);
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
    try { return await originalFetch(url, next); }
    finally { reset(record); }
  };
})();
