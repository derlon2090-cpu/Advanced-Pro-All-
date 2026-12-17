(() => {
  const selectors = '#singleOrderLookup,#premiumLookup,#lookupForm,#accessForm,#orderForm,#login-form,#login';
  const style = document.createElement('style');
  style.textContent = '.ap-honeypot{position:absolute!important;width:1px!important;height:1px!important;overflow:hidden!important;clip-path:inset(50%)!important;opacity:0!important;pointer-events:none!important}';
  document.head.appendChild(style);
  const mount = () => document.querySelectorAll(selectors).forEach(form => {
    if (form.querySelector('input[name="website"]') || form.closest('[hidden]')) return;
    const control = form.querySelector('[type="submit"],button:not([type="button"])');
    if (!control) return;
    control.insertAdjacentHTML('beforebegin', '<label class="ap-honeypot" aria-hidden="true">اترك هذا الحقل فارغًا<input name="website" type="text" tabindex="-1" autocomplete="off" aria-hidden="true"></label>');
  });
  const originalFetch = window.fetch.bind(window);
  window.fetch = (url, options = {}) => {
    const target = new URL(url, location.href);
    if (target.origin !== location.origin || String(options.method || 'GET').toUpperCase() !== 'POST' || !/^\/api\/public\/(?:orders\/lookup|warranty\/lookup|(?:chatgpt|crunchyroll)\/(?:access|lookup))$/.test(target.pathname)) return originalFetch(url, options);
    const form = document.activeElement?.closest?.(selectors) || document.querySelector(selectors);
    const trap = form?.querySelector('input[name="website"]')?.value || '';
    if (!trap || typeof options.body !== 'string') return originalFetch(url, options);
    try { return originalFetch(url, { ...options, body:JSON.stringify({ ...JSON.parse(options.body), website:trap }) }); }
    catch { return originalFetch(url, options); }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once:true }); else mount();
  new MutationObserver(mount).observe(document.documentElement, { childList:true, subtree:true, attributes:true, attributeFilter:['hidden'] });
})();
