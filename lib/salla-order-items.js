import { getSallaAccessToken } from './salla-oauth.js';

export async function loadSallaOrderItems(orderId, { accessToken, fetcher = fetch } = {}) {
  const token = accessToken || await getSallaAccessToken().catch(() => null);
  if (!token || !orderId) return [];
  const response = await fetcher(`https://api.salla.dev/admin/v2/orders/items?order_id=${encodeURIComponent(orderId)}`, {
    headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
    signal: AbortSignal.timeout(8000),
  }).catch(() => null);
  if (!response?.ok) return [];
  const payload = await response.json().catch(() => ({}));
  return Array.isArray(payload.data) ? payload.data : [];
}
