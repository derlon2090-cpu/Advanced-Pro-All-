export function storefrontConfig(request, response, env = process.env) {
  if (request.method !== 'GET') return response.status(405).end();
  let store;
  try {
    store = new URL(env.SALLA_STORE_ORIGIN || env.PUBLIC_STORE_URL || 'https://advanced-pro.com');
  } catch {
    return response.status(503).end();
  }
  response.setHeader('Vary', 'Origin');
  if (store.protocol !== 'https:' || (request.headers?.origin && request.headers.origin !== store.origin)) {
    return response.status(403).end();
  }
  response.setHeader('Access-Control-Allow-Origin', store.origin);
  response.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600');
  return response.status(200).json(publicPointsConfig(env));
}

export function publicPointsConfig(env) {
  const number = (value, allowZero = false) => {
    const n = Number(value);
    return value?.trim() && Number.isFinite(n) && (n > 0 || allowZero && n === 0) ? n : 1;
  };
  const enabled = value => !/^(0|false)$/i.test(value?.trim());
  const label = env.SALLA_POINTS_LABEL;
  return {
    enabled: enabled(env.SALLA_POINTS_ENABLED),
    pointsPerItem: 5,
    pointsPerCurrency: number(env.SALLA_POINTS_RATE, true),
    currencyUnit: number(env.SALLA_POINTS_UNIT),
    minProductPrice: number(env.SALLA_POINTS_MIN_PRICE, true),
    includeSaleProducts: enabled(env.SALLA_POINTS_INCLUDE_SALE),
    rounding: 'floor',
    excludedProductIds: (env.SALLA_POINTS_EXCLUDED_IDS || '').split(/[,\s]+/).filter(id => /^\d+$/.test(id)),
    labelTemplate: label?.includes('{points}') ? label : 'ستحصل على {points} نقطة عند شراء هذا المنتج',
  };
}
