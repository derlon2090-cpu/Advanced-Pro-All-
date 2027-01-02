import { syncSallaReviews } from './salla-review-sync.js';
import { createHash } from 'node:crypto';
import { lookupDiagnostics, upstreamError, sallaOrderError } from './lookup-diagnostics.js';
import { autoRefreshSallaToken } from './salla-oauth.js';
import { syncLateSallaOrders } from './salla-late-orders.js';

const week = 7 * 86400000;
const riyadhDate = ms => new Date(ms + 3 * 3600000).toISOString().slice(0,10);

export function orderRevision(row, start) {
  const date = row.date || row.created_at;
  const value = String(date?.date || date || '').replace(' ','T');
  const zone = date?.timezone || 'Asia/Riyadh';
  const offset = zone === 'Asia/Riyadh' ? '+03:00' : zone === 'UTC' ? 'Z' : '';
  const time = Date.parse(/(?:Z|[+-]\d\d:\d\d)$/.test(value) ? value : offset ? value+offset : '');
  if (!Number.isFinite(time) || !/^\d{1,30}$/.test(String(row.id))) throw new Error('Invalid Salla order metadata');
  if (time < start - week) return null;
  // Signed URLs and relative times in listing responses change without an edit.
  // Hash only durable order fields so unchanged head rows cannot starve backfill.
  const stamp = v => v?.date ?? (typeof v === 'string' || typeof v === 'number' ? v : null);
  const status = v => v?.slug ?? v?.value ?? v?.id ?? stamp(v);
  const address = v => [v?.city?.name ?? v?.city?.id ?? stamp(v?.city),v?.street,v?.district?.name ?? stamp(v?.district),
    v?.postal_code,v?.short_address,v?.building_number,stamp(v?.address),stamp(v)];
  const fields = [
    row.id,row.reference_id,stamp(row.updated_at),stamp(row.last_update),status(row.status),status(row.payment_status),
    status(row.payment?.status),status(row.payment_method),row.total?.amount ?? stamp(row.total),row.customer?.id,
    row.customer?.name,row.customer?.mobile,row.customer?.email,address(row.shipping_address),
    address(row.shipping?.address),address(row.customer),row.items_count,
    Array.isArray(row.items) ? row.items.map(i=>[i.id,i.product?.id,i.product_id,i.sku,i.name,i.quantity]) : null,
    Array.isArray(row.shipments) ? row.shipments.map(s=>[s.id,status(s.status),address(s.ship_to)]) : null,
  ];
  const revision = createHash('sha256').update('term-v1:').update(JSON.stringify(fields)).digest('hex');
  return {id:String(row.id),created_at:new Date(time).toISOString(),revision};
}

// Missing data and permanent API rejections wait for a changed revision.
// A transport failure or unavailable upstream gets one bounded recovery.
export function pollFailure(kind,status) {
  const transient=status===408||status===429||(status>=500&&status<600);
  return transient?'transient_'+kind:kind;
}

async function database(path, body, method='POST') {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const response = await fetch(url+'/rest/v1/'+path,{method,body:JSON.stringify(body),
    headers:{apikey:key,authorization:'Bearer '+key,'content-type':'application/json'},signal:AbortSignal.timeout(4000)});
  if (!response.ok) throw await upstreamError(response);
  if (method==='POST') return response.json();
}

export async function acceptScheduledPoll(request) {
  const ticket=request.headers?.['x-salla-poll-ticket'];
  if (request.method!=='POST' || typeof ticket!=='string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(ticket)) return false;
  return await database('rpc/accept_salla_poll',{p_ticket:ticket}) === true;
}

export async function pollSallaOrders(log=lookupDiagnostics()) {
  const context = {step:'salla_token_load',reason:'TOKEN_LOAD_FAILED',signal:AbortSignal.timeout(8000)};
  const stop = Date.now()+21000;
  let state, merchantId, reviewSync;
  let checked=0, failed=0, assigned=0;
  try {
    const accessToken = await autoRefreshSallaToken({context});
    merchantId = context.merchantId || process.env.SALLA_MERCHANT_ID;
    if (!accessToken || !merchantId || !process.env.SALLA_WEBHOOK_SECRET) throw new Error('Connection incomplete');
    context.step='supabase_lookup';
    context.reason='POLL_LEASE_FAILED';
    [state] = await database('rpc/claim_salla_poll',{p_merchant:merchantId});
    if (!state) return {checked,failed,assigned,busy:true};
    reviewSync = syncSallaReviews({merchant:merchantId, accessToken, scope:context.reviewScope});
    const start = Date.parse(state.started_at);
    const rows = new Map();
    context.step='salla_fetch_order';
    context.reason='ORDER_PAGE_FAILED';
    let next=1;
    // Check page one every tick while advancing the historical scan independently.
    for (const page of new Set([1,state.next_page])) {
      const params = new URLSearchParams({from_date:riyadhDate(start-week),per_page:'30',page:String(page)});
      const response = await fetch('https://api.salla.dev/admin/v2/orders?'+params,{
        headers:{authorization:'Bearer '+accessToken,accept:'application/json'},signal:AbortSignal.timeout(5000)});
      if (!response.ok) throw await sallaOrderError(response,context);
      const list=await response.json();
      if (!Array.isArray(list?.data)) throw new Error('Invalid list');
      for (const row of list.data) {
        // A malformed listing must not block other orders on the same page.
        try {
          const entry=orderRevision(row,start);
          if (entry && !rows.has(entry.id)) rows.set(entry.id,entry);
        } catch(error) {
          log('salla_fetch_order','INVALID_ORDER_METADATA',error);
          failed++;
        }
      }
      const total=Number(list.pagination?.totalPages ?? list.pagination?.total_pages);
      next=(total ? page<total : list.data.length===30) ? page+1 : 1;
    }
    context.step='supabase_upsert';
    context.reason='POLL_QUEUE_FAILED';
    const queue=await database('rpc/queue_salla_poll',{
      p_merchant:merchantId,p_lease:state.lease,p_rows:[...rows.values()],p_next:next,
    });
    for (const job of queue) {
      if (Date.now() >= stop) break;
      const item={poll:true,history:Date.parse(job.created_at)<start,orderedAt:job.created_at,log,signal:AbortSignal.timeout(6500)};
      const failures={};
      const fetcher=async(url,options)=>{
        const path=new URL(url).pathname;
        const kind=path.endsWith('/shipments')?'address':path.endsWith('/orders/items')?'items':'order';
        try {
          const response=await fetch(url,{...options,signal:item.signal});
          if(!response.ok)failures[kind]=response.status;
          return response;
        } catch(error) {
          failures[kind]=503;
          throw error;
        }
      };
      let retry=true;
      try {
        const result=await syncLateSallaOrders({accessToken,merchantId,orderId:job.order_id,context:item,fetcher});
        retry=Boolean(result.failed || item.retryAddress || item.retryItems);
        assigned+=result.assigned;
      } catch (error) {
        failures.order??=error.status ?? (item.signal.aborted||error instanceof TypeError ? 503 : undefined);
        log(item.step || 'salla_fetch_order',item.reason || 'POLL_ITEM_FAILED',error);
      }
      checked++;
      if (retry) failed++;
      context.reason='POLL_MARK_FAILED';
      // An optional shipment lookup must not mask a failed order ingestion.
      const kind=item.retryItems?'items':item.retryAddress&&!failures.order&&item.processingStatus<400?'address':'order';
      // The database owns the retry budget and ignores superseded revisions.
      await database('rpc/finish_salla_poll',{
        p_merchant:merchantId,p_lease:state.lease,p_order_id:job.order_id,p_revision:job.revision,
        p_failure:retry ? pollFailure(kind,failures[kind] ?? (kind==='order'?item.processingStatus:null)) : null,
      });
    }
    return {checked,failed,assigned};
  } catch (error) {
    log(context.step,context.reason,error);
    throw error;
  } finally {
    await reviewSync;
    if (state) await database('salla_poll_state?lease=eq.'+state.lease,{lease:null,locked_until:null},'PATCH')
      .catch(error=>log('supabase_upsert','POLL_RELEASE_FAILED',error));
  }
}
