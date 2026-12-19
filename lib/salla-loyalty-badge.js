import { getSallaAccessToken } from './salla-oauth.js';

const marker = /<div\b[^>]*\bdata-advpro-points\s*=\s*(?:"true"|'true'|true)(?=[\s>])[^>]*>[\s\S]*?<\/div\s*>/gi;

export async function syncProductLoyaltyPointsToSalla(sallaProductId, loyaltyPoints) {
  const token = await getSallaAccessToken();
  if (!token) throw new Error('صلاحية تعديل منتجات سلة غير متاحة.');
  if (!/^\d+$/.test(String(sallaProductId)) || !Number.isInteger(loyaltyPoints)) throw new Error('معرّف منتج سلة غير صالح.');
  const url = 'https://api.salla.dev/admin/v2/products/' + encodeURIComponent(sallaProductId);
  const headers = { authorization: 'Bearer ' + token, accept: 'application/json', 'content-type': 'application/json' };
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
  const product = response.ok ? (await response.json()).data : null;
  if (!product || typeof product.description !== 'string' && product.description !== null) {
    throw new Error('تعذر جلب وصف المنتج من سلة (' + response.status + ').');
  }
  const original = product.description || '';
  const cleaned = original.replace(marker, '').trimEnd();
  const badge = `<div data-advpro-points="true" style="margin-top:12px;padding:10px 14px;border-radius:12px;background:#1e293b;border:1px solid #a3701a;color:#fbbf24;font-weight:700;font-size:13px;display:flex;flex-wrap:wrap;align-items:center;gap:8px"><span>✦ اكسب <strong>${loyaltyPoints} نقطة ولاء</strong> عند شراء هذا المنتج</span><a href="https://my.advpro.app" target="_blank" rel="noopener" style="color:#fff;background:#c2410c;padding:4px 10px;border-radius:8px;text-decoration:none">استبدل نقاطك ↗</a></div>`;
  if (loyaltyPoints <= 0 && cleaned === original.trimEnd()) return false;
  const description = loyaltyPoints > 0 ? cleaned + badge : cleaned;
  if (description === original) return false;
  const updated = await fetch(url, { method: 'PUT', headers, signal: AbortSignal.timeout(8000), body: JSON.stringify({ description }) });
  if (!updated.ok) throw new Error('تعذر تحديث وصف المنتج في سلة (' + updated.status + ').');
  return true;
}

export async function loyaltyMappings(db) {
  const rows = [];
  for (let offset = 0; ; offset += 500) {
    const page = await db('salla_product_mappings?select=salla_product_id,loyalty_points&order=salla_product_id&limit=500&offset=' + offset);
    if (!page.ok) throw new Error('تعذر قراءة نقاط المنتجات.');
    const batch = await page.json();
    rows.push(...batch.filter(row => /^\d+$/.test(row.salla_product_id)).map(row => ({ ...row, loyalty_points: 5 })));
    if (batch.length < 500) return rows;
  }
}

export async function handleStorefrontPoints(request, response, db) {
  if (request.method !== 'GET') return response.status(405).json({ message: 'Method not allowed' });
  response.setHeader('Access-Control-Allow-Origin', '*');
  try {
    const points = Object.fromEntries((await loyaltyMappings(db)).filter(row => row.loyalty_points > 0)
      .map(row => [row.salla_product_id, row.loyalty_points]));
    response.setHeader('Cache-Control', 'public, max-age=300');
    return response.status(200).json(points);
  } catch {
    return response.status(503).json({ message: 'Storefront points unavailable' });
  }
}
