import { isCrunchyrollOrder } from './service-product.js';

export const PORTAL_URLS = Object.freeze({
  main: 'https://advpro.app',
  vault: 'https://vault.advpro.app',
  office: 'https://office.advpro.app',
  crunchyroll: 'https://anime.advpro.app',
  none: null,
});

export function detectedPortalType({ name = '', sku = '' } = {}) {
  if (/^اشتراك جيمني برو شهر\s*\|\s*على [اإ]يميلك\s*\|\s*Gemini Pro(?:\s*\(عرض لفترة محدودة\))?$/i.test(String(name).trim())) return 'main';
  return /crunchy\s*roll|كرانشي/i.test(`${name} ${sku}`) ? 'crunchyroll' : 'none';
}

export function productPortal(item, mapping) {
  const name = item?.product?.name || item?.name || '';
  const sku = item?.product?.sku || item?.sku || '';
  const detected = detectedPortalType({ name, sku });
  const mapped = mapping && Object.hasOwn(PORTAL_URLS, mapping.portal_type) ? mapping.portal_type : null;
  const portalType = mapped === 'none' && mapping.service_type === 'crunchyroll' && detected === 'crunchyroll'
    ? 'crunchyroll' : mapped ?? detected;
  return { portal_type: portalType, portal_url: PORTAL_URLS[portalType] };
}

export function portalLink(portalType, orderNumber) {
  const base = PORTAL_URLS[portalType];
  return base ? `${base}?order=${encodeURIComponent(orderNumber)}` : null;
}

export function portalRoute(order, currentPortal) {
  // Rows created before the portal migration retain their existing service route.
  // A confirmed Crunchyroll order can have a stale "none" route from an older
  // Salla mapping. Its service and product title must both agree before repair.
  const portalType = order?.portal_type === 'none' && isCrunchyrollOrder(order) ? 'crunchyroll' : Object.hasOwn(PORTAL_URLS, order?.portal_type)
    ? order.portal_type : order?.service_type === 'crunchyroll' ? 'crunchyroll' : 'main';
  if (portalType === 'none') return {
    code: 'no_portal_product',
    message: 'رقم طلبك مسجّل لدينا. هذا المنتج يُسلّم مباشرة عبر قنوات المتجر ولا يحتاج إلى بوابة إلكترونية.',
  };
  if (portalType !== currentPortal) return {
    code: 'wrong_portal', targetPortalUrl: PORTAL_URLS[portalType],
    portalName: portalType === 'crunchyroll' ? 'بوابة كرانشي رول' : 'البوابة الرئيسية',
    message: 'رقم طلبك مسجّل في بوابة أخرى. افتح البوابة المناسبة لمتابعة طلبك.',
  };
  return null;
}
