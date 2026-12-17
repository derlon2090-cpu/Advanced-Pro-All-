import { createHash, createHmac } from 'node:crypto';
import { handler as sallaWebhookHandler } from '../api/webhooks/salla.js';

export async function syncLateSallaOrders({ accessToken, merchantId, page = 1, orderId = null, reference = null, fetcher = fetch, webhook = sallaWebhookHandler }) {
  if (!accessToken || !merchantId || !process.env.SALLA_WEBHOOK_SECRET) throw new Error('Salla connection is incomplete');
  if (!Number.isSafeInteger(page) || page < 1 || page > 100) throw new Error('Invalid page');
  const headers = { authorization:`Bearer ${accessToken}`, accept:'application/json' };
  let rows;
  if (orderId) {
    if (!/^\d{1,30}$/.test(String(orderId))) throw new Error('Invalid Salla order ID');
    rows = [{ id:String(orderId) }];
  } else {
    if (reference && !/^\d{1,30}$/.test(reference)) throw new Error('Invalid Salla reference');
    const params = new URLSearchParams({per_page:'10',page:String(page)});
    if (reference) params.set('reference_id', reference);
    const listResponse = await fetcher(`https://api.salla.dev/admin/v2/orders?${params}`, { headers, signal:AbortSignal.timeout(12000) });
    if (!listResponse.ok) throw new Error(`Salla order list failed (${listResponse.status})`);
    const list = await listResponse.json();
    rows = Array.isArray(list.data) ? list.data : [];
    if (reference) {
      rows = rows.filter(order => [order.reference_id,order.number,order.id].some(value => String(value ?? '') === reference));
      if (!rows.length) rows = [{id:reference}];
    }
  }
  const results = [];
  for (const summary of rows) {
    if (!summary?.id) continue;
    const detailResponse = await fetcher(`https://api.salla.dev/admin/v2/orders/${encodeURIComponent(summary.id)}`, { headers, signal:AbortSignal.timeout(8000) }).catch(() => null);
    const detailPayload = detailResponse?.ok ? await detailResponse.json().catch(() => null) : null;
    const detail = detailPayload?.data?.order || detailPayload?.data;
    if (!detail?.id || (reference && ![detail.reference_id,detail.number,detail.id].some(value => String(value ?? '') === reference))) {
      results.push({orderId:String(summary.id),status:reference && detailResponse?.status === 404 ? 'not_found' : 'fetch_failed'});
      continue;
    }
    const raw = Buffer.from(JSON.stringify({ event:'order.updated', merchant:{ id:merchantId }, data:detail }));
    const eventId = 'reconcile:' + createHash('sha256').update(raw).digest('hex');
    const signature = createHmac('sha256', process.env.SALLA_WEBHOOK_SECRET).update(raw).digest('hex');
    const reply = { statusCode:200, status(code){ this.statusCode=code; return this; }, json(body){ this.body=body; return this; } };
    await webhook({ method:'POST', query:{}, headers:{ 'x-salla-signature':signature, 'x-salla-event-id':eventId }, body:raw }, reply);
    const status = reply.statusCode >= 400 || !reply.body?.accepted ? 'failed'
      : reply.body.duplicate ? 'already_synced'
      : reply.body.assigned ? 'assigned'
      : reply.body.paymentPending ? 'pending_payment'
      : reply.body.pendingAssignment ? 'pending_inventory' : 'processed';
    results.push({ orderId:String(detail.id), status });
  }
  return { page, checked:results.length, assigned:results.filter(item=>item.status==='assigned').length,
    failed:results.filter(item=>['failed','fetch_failed','not_found'].includes(item.status)).length,
    nextPage:!orderId && !reference && rows.length === 10 && page < 100 ? page+1 : null, results };
}
