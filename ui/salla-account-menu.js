(() => {
  const hub = 'https://my.advpro.app';
  if (location.origin !== 'https://advanced-pro.com' || window.advproMenuLoaded) return;
  window.advproMenuLoaded = true;
  const selector = '.s-user-menu-dropdown-list, salla-user-menu ul, .s-user-menu-dropdown';
  const marker = '[data-advpro-loyalty]';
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
    link.className = 's-user-menu-dropdown-item';
    link.dataset.advproLoyalty = '';
    link.dir = 'rtl';
    link.style.cssText = 'display:flex;align-items:center;gap:10px;text-decoration:none;min-height:44px';
    const icon = document.createElement('span');
    icon.textContent = '☆';
    icon.setAttribute('aria-hidden','true');
    icon.style.cssText = 'color:#F47521;font:24px/1 Arial';
    const title = document.createElement('span');
    title.textContent = 'نقاط الولاء';
    const badge = document.createElement('small');
    badge.style.cssText = 'margin-inline-start:auto;font-weight:bold;font-variant-numeric:tabular-nums;white-space:nowrap';
    badge.hidden = balance == null;
    if (!badge.hidden) badge.textContent = balance + ' نقطة';
    link.append(icon, title, badge);
    link.addEventListener('click', open);
    const item = row.tagName === 'LI' ? document.createElement('li') : link;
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
