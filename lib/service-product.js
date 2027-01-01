const productText = order => String(order?.product_name || '').trim();

export const isAccountService = value => value === 'vault' || value === 'office';

export function identifiedService(order) {
  const title = productText(order);
  if (/gemini|جيم(?:يني|ناي)|جيمني|google\s*one/i.test(title)) return 'gemini';
  if (/deep\s*seek|ديب\s*سيك/i.test(title)) return 'deepseek';
  if (/crunchy\s*roll|كرانشي\s*رول/i.test(title)) return 'crunchyroll';
  if (/chat\s*gpt|openai|شات\s*(?:جي\s*بي\s*تي|GPT)/i.test(title)) return 'chatgpt';
  return order?.service_type || order?.portal_type || '';
}

export const isCrunchyrollOrder = order =>
  order?.service_type === 'crunchyroll' && /crunchy\s*roll|كرانشي/i.test(productText(order));

export const isChatgptOrder = order =>
  order?.service_type === 'chatgpt' && /chatgpt|openai|شات\s*(?:جي\s*بي\s*تي|GPT)/i.test(productText(order));

export function portalForOrder(order, token = '') {
  const suffix = token ? `/${encodeURIComponent(token)}` : '';
  if (isCrunchyrollOrder(order)) return `https://anime.advpro.app${suffix}`;
  if (isChatgptOrder(order)) return `https://gpt.advpro.app${suffix}`;
  return token ? `https://advpro.app/track/${encodeURIComponent(token)}` : 'https://advpro.app';
}

export function wrongProductMessage(order, expectedName) {
  const actual = productText(order) || 'منتج رقمي آخر';
  return `هذا الطلب يخص منتج (${actual}) وليس اشتراك ${expectedName}.`;
}
