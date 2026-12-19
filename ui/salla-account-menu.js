(() => {
  const hub = 'https://my.advpro.app';
  if (location.origin !== 'https://advanced-pro.com' || window.advproMenuLoaded) return;
  window.advproMenuLoaded = true;
  const selector = '.s-user-menu-dropdown-list, salla-user-menu ul, .s-user-menu-dropdown';
  const marker = '[data-advpro-loyalty]';
  const style = document.createElement('style');
  style.textContent = `
    a[data-advpro-loyalty] {
      display:flex; align-items:center; box-sizing:border-box; min-height:44px;
      text-decoration:none; text-align:start; gap:.625rem; line-height:1.5;
    }
    a[data-advpro-loyalty]:hover, a[data-advpro-loyalty]:focus-visible {
      background-color:rgba(244,117,33,.08);
    }
    a[data-advpro-loyalty]:focus-visible { outline:2px solid #f47521; outline-offset:-3px }
    a[data-advpro-loyalty] > svg {
      display:block; flex:none; width:1.125rem; height:1.125rem;
      fill:none; stroke:currentColor; stroke-width:1.8; stroke-linejoin:round; stroke-linecap:round;
    }
    a[data-advpro-loyalty] > svg:first-child { color:#f47521 }
    a[data-advpro-loyalty] > span { flex:1; font-weight:600; min-width:3em }
    a[data-advpro-loyalty] > small {
      font:inherit; font-size:.78rem; font-weight:700; line-height:1.65;
      font-variant-numeric:tabular-nums; padding:1px .55rem; border-radius:999px;
      background:rgba(244,117,33,.10); border:1px solid rgba(244,117,33,.24);
      text-align:center; overflow-wrap:anywhere; max-width:50%; cursor:default;
    }
    a[data-advpro-loyalty] > small[data-verified=false] { background:none; border:0; padding:0; font-weight:500; opacity:.85 }
    a[data-advpro-loyalty] > svg:last-child { display:block; flex:0 0 1rem; width:1rem; height:1rem; color:#F47521; stroke-width:2.2 }
  `;
  document.head.append(style);
  function symbol(path) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const shape = document.createElementNS(svg.namespaceURI, 'path');
    shape.setAttribute('d', path);
    svg.append(shape);
    return svg;
  }
  const cacheKey = 'advpro-verified-points-v1';
  const format = new Intl.NumberFormat('ar-SA-u-nu-latn');
  let portal, owner, balance, expiry, expiresAt;
  let pending, retry, attempts = 0, retryAfter = 0;
  function customer() {
    const config = window.salla?.config;
    const user = config?.get?.('user');
    const id = user?.id || config?.get?.('user.id');
    return user?.type !== 'guest' && /^[1-9]\d{0,19}$/.test(id) ? String(id) : '';
  }
  function render(badge) {
    const text = balance == null ? (pending || attempts < 3 ? '…' : 'إعادة المحاولة') : format.format(balance) + ' نقطة';
    badge.title = balance != null ? 'رصيدك الحالي' : pending ? 'جارٍ تحميل الرصيد' : 'تعذّر التحقق من الرصيد';
    if (badge.textContent !== text) badge.textContent = text;
    badge.dataset.verified = String(balance != null);
  }
  function show(points, until = Date.now() + 300000) {
    clearTimeout(expiry);
    balance = Number.isSafeInteger(points) ? points : null;
    expiresAt = until;
    for (const badge of document.querySelectorAll(marker + ' small')) render(badge);
    try {
      if (balance == null) sessionStorage.removeItem(cacheKey);
      else sessionStorage.setItem(cacheKey, JSON.stringify({owner, balance, until}));
    } catch {}
    if (balance != null) expiry = setTimeout(() => {
      show(null);
      if (!document.hidden) restore();
    }, Math.max(0, until - Date.now()));
  }
  function orderRows(data) {
    for (let depth = 0; data && depth < 6; depth++) {
      if (Array.isArray(data)) return data;
      if (data.success === false || Number(data.status) >= 400) return;
      data = data.orders ?? data.data ?? data.items ?? data.results;
    }
  }
  function phoneOf(...profiles) {
    for (const profile of profiles) {
      const raw = profile?.mobile ?? profile?.phone ?? profile;
      const digits = String(raw?.number ?? raw?.value ?? raw ?? '').replace(/[\s()+.-]/g,'')
        .replace(/[٠-٩]/g, n => n.charCodeAt(0) - 1632);
      if (/^(?:(?:00966|966)0?|0)?5\d{8}$/.test(digits)) return digits;
    }
  }
  function scheduleRetry() {
    clearTimeout(retry);
    if (++attempts >= 3) return;
    retryAfter = Date.now() + attempts * 1500;
    retry = setTimeout(restore, attempts * 1500 + 20);
  }
  async function load(id) {
    const task = pending = new AbortController();
    const timer = setTimeout(() => task.abort(), 12000);
    let points = null;
    show(null);
    try {
      const s = window.salla;
      const aborted = new Promise((_, reject) => task.signal.addEventListener('abort', reject, {once:true}));
      const result = await Promise.race([s.order.fetch({page:1}), aborted]);
      if (task !== pending || customer() !== id) return;
      const rows = orderRows(result);
      if (!Array.isArray(rows)) return;
      if (!rows.length) {
        points = 0;
        return;
      }
      const orders = [...new Set(rows.flatMap(row => {
        const o = row?.order ?? row;
        return [o?.id, o?.order_id, o?.reference_id, o?.order_number, o?.number];
      }).map(n => String(n ?? '').replace(/^#/, '')).filter(n => /^[0-9]{1,30}$/.test(n)))].slice(0,5);
      const currentPhone = () => phoneOf(s.config.get('user'), s.config.get('user.mobile'));
      const purchaser = rows[0]?.customer ?? rows[0]?.order?.customer;
      let mobile = currentPhone() || (String(purchaser?.id) === id && phoneOf(purchaser));
      if (!mobile && s.profile?.info) {
        const info = await Promise.race([s.profile.info(), aborted]);
        const profile = info?.data?.data ?? info?.data ?? info;
        if (task !== pending || customer() !== id || (profile?.id && String(profile.id) !== id)) return;
        mobile = currentPhone() || phoneOf(profile?.user, profile);
      }
      if (!mobile || !orders.length) return;
      const res = await fetch('https://advpro.app/api/public/lookup?action=storefront_balance', {
        method:'POST', credentials:'omit', signal:task.signal, headers:{'Content-Type':'application/json'},
        body:JSON.stringify({customerId:id, mobile, orders})
      });
      if (res.ok) points = (await res.json()).points;
    } catch {
      // A failed verification is distinct from a verified zero.
    } finally {
      clearTimeout(timer);
      if (pending === task) {
        pending = null;
        if (customer() !== id) forget();
        else {
          if (Number.isSafeInteger(points)) attempts = retryAfter = 0;
          else scheduleRetry();
          show(points);
        }
      }
    }
  }
  function restore() {
    const id = customer();
    if (owner && owner !== id) forget();
    if (balance != null && Date.now() >= expiresAt) show(null);
    if (balance != null || pending || retryAfter > Date.now() || !document.querySelector(marker)) return;
    if (!id || !window.salla?.order?.fetch) {
      if (attempts < 3) scheduleRetry();
      if (attempts >= 3) show(null);
      return;
    }
    owner = id;
    try {
      const stored = JSON.parse(sessionStorage.getItem(cacheKey));
      if (stored?.owner === id && Number.isSafeInteger(stored.balance)
        && stored.until > Date.now() && stored.until <= Date.now() + 300000) return show(stored.balance, stored.until);
    } catch {}
    load(id);
  }
  function forget() {
    pending?.abort();
    pending = null;
    clearTimeout(retry);
    attempts = retryAfter = 0;
    portal = owner = null;
    show(null);
  }
  function open(event) {
    if (event.target.closest('small')) {
      event.preventDefault();
      attempts = retryAfter = 0;
      restore();
      return;
    }
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || !customer()) return;
    owner = customer();
    portal = window.open(hub + '/#salla-points', '_blank');
    if (portal) event.preventDefault();
  }
  window.addEventListener('message', event => {
    if (!portal || event.source !== portal || event.origin !== hub || !event.data) return;
    if (owner !== customer()) return forget();
    if (event.data.type === 'advpro-ready') {
      portal.postMessage({type:'advpro-account', id:owner}, hub);
    } else if (event.data.type === 'advpro-balance' && event.data.id === owner) {
      if (Number.isSafeInteger(event.data.points)) {
        pending?.abort();
        pending = null;
        show(event.data.points);
      }
    }
  });
  function mount(menu) {
    if (menu.querySelector(marker) || menu.closest(marker)) return;
    const logout = menu.querySelector('.s-user-menu-dropdown-item-logout, a[href*="/logout"]');
    const wallet = menu.querySelector('a[href*="/wallet"]');
    const reference = wallet || logout || menu.querySelector('a[href*="/orders"],a[href*="/profile"]');
    if (!reference || menu.querySelector('a[href^="https://my.advpro.app"]')) return;
    const row = reference.closest('li') || reference.closest('.s-user-menu-dropdown-item') || reference;
    if (!menu.contains(row)) return;
    const link = document.createElement('a');
    link.href = hub + '/#salla-points';
    link.dataset.advproLoyalty = '';
    link.dir = 'rtl';
    link.title = 'فتح بوابة الولاء';
    const icon = symbol('M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 6.4l1.7 3.5 3.9.6-2.8 2.7.6 3.9-3.4-1.8-3.4 1.8.6-3.9-2.8-2.7 3.9-.6Z');
    const arrow = symbol('m15 5-7 7 7 7');
    const title = document.createElement('span');
    title.textContent = 'نقاط الولاء';
    const badge = document.createElement('small');
    badge.setAttribute('aria-live','polite');
    render(badge);
    link.append(icon, title, badge, arrow);
    link.addEventListener('click', open);
    const item = row.tagName === 'LI' ? document.createElement('li') : link;
    item.className = 's-user-menu-dropdown-item';
    if (item !== link) item.append(link);
    if (!wallet && logout) row.before(item);
    else row.after(item);
    restore();
  }
  function scan(node) {
    if (node.nodeType !== 1 || node.closest(marker)) return;
    if (owner && owner !== customer()) forget();
    const parent = node.closest(selector);
    if (parent) mount(parent);
    for (const list of node.querySelectorAll(selector)) mount(list);
  }
  scan(document.body);
  new MutationObserver(records => {
    for (const record of records) {
      for (const node of record.addedNodes) scan(node);
      if (record.removedNodes.length && record.target.matches?.(selector)) mount(record.target);
    }
  }).observe(document.body, {subtree:true, childList:true});
  document.addEventListener('click', e => {
    if (e.target.closest?.('.s-user-menu-dropdown-item-logout,a[href*="/logout"]')) forget();
  }, true);
  window.addEventListener('pageshow', restore);
  document.addEventListener('salla::ready', restore);
  window.addEventListener('focus', restore);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) restore();
  });
  document.addEventListener('click', event => {
    if (event.target.closest?.('salla-user-menu,.s-user-menu-trigger')) restore();
  }, true);
})();
