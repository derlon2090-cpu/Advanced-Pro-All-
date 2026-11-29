(() => {
  const portal = 'https://advpro.app';
  if (document.getElementById('advpro-loyalty-style')) return;
  const style = document.createElement('style');
  style.id = 'advpro-loyalty-style';
  style.textContent = '.advpro-loyalty-badge{display:inline-flex;align-items:center;width:fit-content;margin:.35rem 0;padding:.3rem .65rem;border:1px solid #a3701a;border-radius:999px;background:#292110;color:#ffdc84;font-size:.82rem;font-weight:700;line-height:1.5;text-decoration:none;max-width:100%}';
  document.head.append(style);
  fetch(portal + '/api/public/customer/storefront-points', { credentials: 'omit' }).then(response => {
    if (!response.ok) throw new Error('Points unavailable');
    return response.json();
  }).then(points => {
    const productId = href => String(href || '').match(/\/p(\d+)(?=[/?#]|$)/)?.[1];
    const cards = 'salla-product-card,custom-salla-product-card,.s-product-card,.product-card,[data-product-id]';
    const price = '.s-product-card-price,.s-product-card-prices,.product-price,[data-product-price]';
    const place = (node, id, anchor) => {
      if (!anchor || !points[id] || node.querySelector('.advpro-loyalty-badge')) return;
      const badge = document.createElement('span');
      badge.className = 'advpro-loyalty-badge';
      badge.textContent = '✦ اكسب ' + points[id] + ' نقطة ولاء';
      anchor.after(badge);
    };
    const draw = () => {
      document.querySelectorAll(cards).forEach(card => {
        const id = card.dataset.productId || card.getAttribute('product-id') || productId(card.querySelector('a[href*="/p"]')?.href);
        place(card, id, card.querySelector(price) || card.querySelector('h2,h3,h4,.s-product-card-content-title'));
      });
      const main = document.querySelector('main');
      place(main || document.body, productId(location.pathname), main?.querySelector('.product-single__price,.total-price,[data-product-price]') || main?.querySelector('h1'));
    };
    let scheduled = false;
    new MutationObserver(() => {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => { scheduled = false; draw(); });
    }).observe(document.body, { childList: true, subtree: true });
    draw();
  }).catch(() => {});
})();
