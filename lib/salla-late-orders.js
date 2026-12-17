import { createHmac } from 'node:crypto';
import sallaWebhookHandler from '../api/webhooks/salla.js';
import { loadSallaOrderItems } from './salla-order-items.js';

export async function syncLateSallaOrders({ accessToken, merchantId, page = 1, orderId = null, fetcher = fetch, webhook = sallaWebhookHandler }) {
  if (!accessToken || !merchantId || !process.env.SALLA_WEBHOOK_SECRET) throw new Error('Salla connection is incomplete');
  if (!Number.isSafeInteger(page) || page < 1 || page > 100) throw new Error('Invalid page');
  const headers = { authorization:`Bearer ${accessToken}`, accept:'application/json' };
  let rows;
  if (orderId) {
    if (!/^\d{1,30}$/.test(String(orderId))) throw new Error('Invalid Salla order ID');
    rows = [{ id:String(orderId) }];
  } else {
    const listResponse = await fetcher(`https://api.salla.dev/admin/v2/orders?per_page=10&page=${page}`, { headers, signal:AbortSignal.timeout(12000) });
    if (!listResponse.ok) throw new Error(`Salla order list failed (${listResponse.status})`);
    const list = await listResponse.json();
    rows = Array.isArray(list.data) ? list.data : [];
  }
  const results = [];
  for (const summary of rows) {
    if (!summary?.id) continue;
    const detailResponse = await fetcher(`https://api.salla.dev/admin/v2/orders/${encodeURIComponent(summary.id)}`, { headers, signal:AbortSignal.timeout(12000) });
    if (!detailResponse.ok) { results.push({ orderId:String(summary.id), status:'fetch_failed' }); continue; }
    const detailPayload = await detailResponse.json();
    const detail = detailPayload.data?.order || detailPayload.data || summary;
    if (!Array.isArray(detail.items) || !detail.items.length) detail.items = await loadSallaOrderItems(detail.id, { accessToken, fetcher });
    const payment = String(detail.payment_status?.slug || detail.payment_status || detail.payment?.status?.slug || detail.payment?.status || '').toLowerCase();
    if (!['paid','completed'].includes(payment)) { results.push({ orderId:String(summary.id), status:'unpaid' }); continue; }
    const eventId=`manual-sync:${detail.id}:${detail.updated_at || detail.date?.updated || payment}`;
    const raw = Buffer.from(JSON.stringify({ event:'order.payment.updated', event_id:eventId, merchant:{ id:merchantId }, data:detail }));
    const signature = createHmac('sha256', process.env.SALLA_WEBHOOK_SECRET).update(raw).digest('hex');
    const reply = { statusCode:200, status(code){ this.statusCode=code; return this; }, json(body){ this.body=body; return this; } };
    await webhook({ method:'POST', query:{}, headers:{ 'x-salla-signature':signature, 'x-salla-event-id':eventId }, body:raw }, reply);
    results.push({ orderId:String(detail.id), status:reply.statusCode >= 400 ? 'failed' : reply.body?.duplicate ? 'already_synced' : reply.body?.assigned ? 'assigned' : reply.body?.pendingAssignment ? 'pending_inventory' : 'processed' });
  }
  return { page, checked:results.length, assigned:results.filter(item=>item.status==='assigned').length,
    failed:results.filter(item=>['failed','fetch_failed'].includes(item.status)).length,
    nextPage:!orderId && rows.length === 10 && page < 100 ? page+1 : null, results };
}
