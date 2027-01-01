// Display only. Access and portal routing use service-product.js.
const services = [
  ['office', 'Microsoft Office', '#f25022', /\boffice\b|[اأ]وفيس|microsoft\s*365/i],
  ['vault', 'خزنة الحسابات', '#ff8739', /\bvault\b|خزنة الحسابات/i],
  ['crunchyroll', 'كرانشي رول', '#f47521', /crunchy|كرانشي|[اأ]نمي|anime/i],
  ['gemini', 'Google Gemini', '#3b82f6', /gemini|جيميناي|جيميني|جيمني|\bai pro\b|google one/i],
  ['deepseek', 'DeepSeek', '#4d6bfe', /deep\s*seek|ديب\s*سيك/i],
  ['xbox', 'Xbox Game Pass', '#107c10', /xbox|game ?pass|[قج]يم باس|[اإأ]كس ?بوكس/i],
  ['chatgpt', 'ChatGPT', '#10866d', /chat ?gpt|openai|gpt|شات جي بي تي/i],
  ['discord', 'Discord Nitro', '#5865f2', /discord|nitro|ديسكورد|نيترو/i],
  ['netflix', 'Netflix', '#e50914', /netflix|نتفلكس/i],
  ['youtube', 'YouTube Premium', '#ef1515', /youtube|يوتيوب/i],
  ['canva', 'Canva', '#008ca6', /canva|كانفا/i],
];

export function serviceMeta(order = {}) {
  for (const field of ['product_name','product_title','title','package_name','service_type','portal_type','tier_type']) {
    const value = String(order[field] || '').replace(/[_\s-]+/g, ' ');
    const match = services.find(([, , , pattern]) => pattern.test(value));
    if (match) {
      const [id, name, color] = match;
      return { id, name, color };
    }
  }
  const label = order.package_name || order.product_name || order.title || order.product_title || '';
  const name = String(label).split(/[-|–—]/)[0].trim().split(/\s+/).slice(0, 2).join(' ').slice(0, 24);
  return { id: 'service', name: name || 'خدمة رقمية', color: '#475569' };
}

export function ServiceIcon(order, size = 20) {
  const { id } = serviceMeta(order);
  const icon = document.createElement('img');
  icon.src = '/assets/icons/services/' + id + '.svg';
  icon.alt = '';
  icon.width = icon.height = size;
  icon.style.cssText = `width:${size}px;height:${size}px;flex:none;border-radius:${size / 4}px;vertical-align:middle;margin-inline-end:${size === 20 ? 6 : 0}px`;
  return icon;
}
