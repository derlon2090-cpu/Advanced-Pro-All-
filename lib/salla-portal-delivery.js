import { getSallaAccessToken } from './salla-oauth.js';
import { portalLink } from './portal-routing.js';

const itemPath = (orderId, key) => `salla_order_portal_items?order_id=eq.${encodeURIComponent(orderId)}&item_key=eq.${encodeURIComponent(key)}`;

export async function dispatchSallaPortalLinks({ db, orderId, sallaOrderId, orderNumber, items, fetcher = fetch, tokenProvider = getSallaAccessToken }) {
  const active = items.filter(item => item.portal_type !== 'none');
  if (!active.length) return { ok: true, dispatched: false };
  const token = await tokenProvider().catch(() => null);
  if (!token) return { ok: false, reason: 'salla_token_unavailable' };
  for (const item of active) {
    const claimed = await db('rpc/claim_salla_portal_item', {
      method: 'POST', body: JSON.stringify({ p_order_id: orderId, p_item_key: item.item_key }),
    });
    if (!claimed.ok) return { ok: false, reason: 'claim_failed' };
    if (await claimed.json() !== true) continue;
    const link = portalLink(item.portal_type, orderNumber);
    const url = item.salla_order_item_id
      ? `https://api.salla.dev/admin/v2/orders/items/${encodeURIComponent(item.salla_order_item_id)}/digital`
      : `https://api.salla.dev/admin/v2/orders/${encodeURIComponent(sallaOrderId)}/histories`;
    const body = item.salla_order_item_id ? { file_url: link } : { note: link };
    let delivered;
    try {
      delivered = await fetcher(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
    } catch { delivered = null; }
    if (!delivered?.ok) {
      await db(itemPath(orderId, item.item_key), { method: 'PATCH', body: JSON.stringify({ dispatch_claimed_at: null }) }).catch(() => null);
      return { ok: false, reason: 'salla_delivery_failed' };
    }
    const marked = await db(itemPath(orderId, item.item_key), {
      method: 'PATCH', body: JSON.stringify({ portal_link_dispatched: true }),
    });
    if (!marked.ok) return { ok: false, reason: 'delivery_record_failed' };
  }
  const status = await db(`salla_order_portal_items?select=item_key,portal_type,portal_link_dispatched&order_id=eq.${encodeURIComponent(orderId)}`);
  if (!status.ok) return { ok: false, reason: 'delivery_status_failed' };
  const rows = await status.json();
  const dispatched = active.every(item => rows.some(row => row.item_key === item.item_key && row.portal_link_dispatched));
  if (!dispatched) return { ok: false, reason: 'delivery_pending' };
  const updated = await db(`orders?id=eq.${encodeURIComponent(orderId)}`, {
    method: 'PATCH', body: JSON.stringify({ portal_link_dispatched: true }),
  });
  return updated.ok ? { ok: true, dispatched: true } : { ok: false, reason: 'order_flag_failed' };
}
