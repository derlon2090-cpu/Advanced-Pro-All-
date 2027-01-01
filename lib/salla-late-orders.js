import { createHash, createHmac } from 'node:crypto';
import { sallaOrderError } from './lookup-diagnostics.js';
import { handler as sallaWebhookHandler } from '../api/webhooks/salla.js';

export async function syncLateSallaOrders({ accessToken, merchantId, page = 1, orderId = null, reference = null, fetcher = fetch, webhook = sallaWebhookHandler, context }) {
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
    if (!listResponse.ok) throw await sallaOrderError(listResponse,context);
    const list = await listResponse.json();
    if (context && !Array.isArray(list?.data)) throw new Error('Invalid order list');
    rows = Array.isArray(list.data) ? list.data : [];
    if (reference) {
      rows = rows.filter(order => [order.reference_id,order.number,order.id].some(value => String(value ?? '') === reference));
      if (!rows.length && context) return {checked:0,assigned:0,failed:0,results:[{status:'not_found'}]};
      if (!rows.length) rows = [{id:reference}];
      else rows = rows.slice(0,1);
    }
  }
  const results = [];
  for (const summary of rows) {
    if (!summary?.id) continue;
    if (context) {
      context.step = 'salla_fetch_order';
      context.reason = 'ORDER_DETAIL_FAILED';
    }
    const detailResponse = await fetcher(`https://api.salla.dev/admin/v2/orders/${encodeURIComponent(summary.id)}`, { headers, signal:AbortSignal.timeout(8000) }).catch(error => {
      if (context) throw error;
      return null;
    });
    if (context && !detailResponse.ok && detailResponse.status !== 404) throw Object.assign(new Error('Order detail failed'), {status:detailResponse.status});
    const detailPayload = detailResponse?.ok ? await detailResponse.json().catch(() => null) : null;
    const detail = detailPayload?.data?.order || detailPayload?.data;
    if (detail?.id && String(detail.id) === String(summary.id)) {
      if (!detail.date && !detail.created_at) detail.date = summary.date || summary.created_at;
      for (const key of ['customer','shipping','shipping_address','shipments','reference_id']) {
        if (detail[key] == null && summary[key] != null) detail[key] = summary[key];
      }
    }
    if (!detail?.id || (context && String(detail.id) !== String(summary.id)) || (reference && ![detail.reference_id,detail.number,detail.id].some(value => String(value ?? '') === reference))) {
      if (context && detailResponse.status !== 404) {
        context.signal.throwIfAborted();
        context.reason = 'INVALID_ORDER_DETAIL';
        throw new Error('Invalid detail');
      }
      results.push({orderId:String(summary.id),status:reference && detailResponse?.status === 404 ? 'not_found' : 'fetch_failed'});
      continue;
    }
    if (context?.poll && !detail.shipping?.address && !detail.shipping_address && !detail.shipments?.length && detail.shipping_status !== 'not_shippable') {
      try {
        const shipments = await fetcher(`https://api.salla.dev/admin/v2/shipments?order_id=${encodeURIComponent(detail.id)}`, {headers});
        if (!shipments.ok) throw Object.assign(new Error('Shipment lookup failed'),{status:shipments.status});
        const data = (await shipments.json()).data;
        if (Array.isArray(data)) detail.shipments = data.filter(s=>String(s.order_id ?? s.order?.id ?? detail.id) === String(detail.id));
      } catch (error) {
        context.log('salla_fetch_order','SHIPMENT_FETCH_FAILED',error);
        context.retryAddress = true;
      }
    }
    const raw = Buffer.from(JSON.stringify({ event:'order.updated', merchant:{ id:merchantId }, data:detail }));
    const eventId = (context?.history ? 'history:term-v1:' : 'reconcile:') + createHash('sha256').update(raw).digest('hex');
    const signature = createHmac('sha256', process.env.SALLA_WEBHOOK_SECRET).update(raw).digest('hex');
    const reply = { statusCode:200, status(code){ this.statusCode=code; return this; }, json(body){ this.body=body; return this; } };
    if (context) {
      context.step = 'supabase_upsert';
      context.reason = 'WEBHOOK_FAILED';
    }
    await webhook({ method:'POST', query:{}, headers:{ 'x-salla-signature':signature, 'x-salla-event-id':eventId }, body:raw }, reply,
      context ? {context,fetcher,accessToken} : undefined);
    if (context?.poll) context.processingStatus=reply.statusCode;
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
