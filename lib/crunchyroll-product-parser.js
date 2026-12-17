const digits = value => String(value || '').replace(/[٠-٩۰-۹]/g, digit => String('٠١٢٣٤٥٦٧٨٩'.indexOf(digit) >= 0
  ? '٠١٢٣٤٥٦٧٨٩'.indexOf(digit) : '۰۱۲۳۴۵۶۷۸۹'.indexOf(digit)));

export function parseCrunchyrollProduct(item = {}, mapping = null) {
  const product = item.product || item;
  const options = Array.isArray(item.options) ? item.options : [];
  const text = digits([product.name, item.name, product.sku, item.sku,
    ...options.flatMap(option => [option.name, option.value?.name || option.value])].filter(Boolean).join(' ')).toLowerCase();
  const tierType = ['shared_profile','private_account'].includes(mapping?.tier_type) ? mapping.tier_type
    : /حساب\s*خاص|حساب\s*كامل|private\s*account|full\s*account|1\s*\/\s*1/.test(text) ? 'private_account' : 'shared_profile';
  const durationDays = Number.isInteger(Number(mapping?.duration_days)) && Number(mapping.duration_days) > 0
    ? Number(mapping.duration_days)
    : /(?:365|360)\s*(?:d|day|يوم)|12\s*(?:month|mo|شهر)|1\s*(?:year|yr|سنة)|سنة|سنوي|عام\s*كامل/.test(text) ? 365
      : /180\s*(?:d|day|يوم)|6\s*(?:m|mo|month|شهر|أشهر)|ستة\s*أشهر|نصف\s*سنة/.test(text) ? 180
        : /90\s*(?:d|day|يوم)|3\s*(?:m|mo|month|شهر|أشهر)|ثلاثة\s*أشهر/.test(text) ? 90 : 30;
  return { tier_type: tierType, requested_account_mode: tierType === 'private_account' ? 'private' : 'shared', duration_days: durationDays };
}
