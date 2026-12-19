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
      text-align:center; overflow-wrap:anywhere; max-width:50%;
    }
    a[data-advpro-loyalty] > small[hidden] { display:none }
    a[data-advpro-loyalty] > svg:last-child { width:.9rem; height:.9rem; opacity:.55 }
    a[data-advpro-loyalty] > small:not([hidden]) + svg { display:none }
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
  let portal, owner, balance, expiry;
  const customer = () => {
    const user = window.salla?.config?.get?.('user');
    return user?.type !== 'guest' && /^[1-9]\d*$/.test(user?.id) ? String(user.id) : '';
  };
  function show(points) {
    clearTimeout(expiry);
    balance = Number.isSafeInteger(points) ? points : null;
    for (const badge of document.querySelectorAll(marker + ' small')) {
      badge.hidden = balance == null;
      badge.textContent = balance == null ? '' : balance + ' نقطة';
    }
    if (balance != null) expiry = setTimeout(() => show(null), 300000);
  }
  function forget() {
    portal = owner = null;
    show(null);
  }
  function open(event) {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || !customer()) return;
    forget();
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
      show(event.data.points);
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
    link.href = hub + '/';
    link.dataset.advproLoyalty = '';
    link.dir = 'rtl';
    const icon = symbol('M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 6.4l1.7 3.5 3.9.6-2.8 2.7.6 3.9-3.4-1.8-3.4 1.8.6-3.9-2.8-2.7 3.9-.6Z');
    const arrow = symbol('m15 5-7 7 7 7');
    const title = document.createElement('span');
    title.textContent = 'نقاط الولاء';
    const badge = document.createElement('small');
    badge.hidden = balance == null;
    if (!badge.hidden) badge.textContent = balance + ' نقطة';
    link.append(icon, title, badge, arrow);
    link.addEventListener('click', open);
    const item = row.tagName === 'LI' ? document.createElement('li') : link;
    item.className = 's-user-menu-dropdown-item';
    if (item !== link) item.append(link);
    if (!wallet && logout) row.before(item);
    else row.after(item);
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
  window.addEventListener('pagehide', forget);
})();
