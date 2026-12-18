import { createHmac } from 'node:crypto';
import { takePublicRateLimit, trustedClientIp } from './shared-rate-limit.js';
import { autoRefreshSallaToken } from './salla-oauth.js';
import { lookupDiagnostics, upstreamError } from './lookup-diagnostics.js';

const pending = new Map();
const misses = new Map();
const retrySeconds = 30;
let consecutiveFailures = 0, openUntil = 0;

// Count each upstream request once, even if several lookups share it.
function recordOutcome(result) {
  if (result.step === 'supabase_upsert') consecutiveFailures = 0;
  if (result.step !== 'salla_fetch_order' && result.status !== 'not_found') return result;
  const error = result.error;
  const transient = error?.status === 503 || ['TimeoutError','AbortError'].includes(error?.name) ||
    ['ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT'].includes(error?.cause?.code || error?.code);
  if (!transient) consecutiveFailures = 0;
  else if (++consecutiveFailures >= 3) {
    openUntil = Date.now() + retrySeconds * 1000;
    consecutiveFailures = 0;
  }
  return result;
}

async function synchronize(db, keyHash, orderNumber, log) {
  const context = {step:'supabase_lookup',reason:'ORDER_GUARD_FAILED',log};
  try {
    const lease = await db('rpc/take_public_rate_limit', {
      method:'POST',
      body:JSON.stringify({p_scope:'salla_lookup_order',p_key_hash:keyHash,p_limit:1,p_window_seconds:retrySeconds}),
    });
    if (!lease.ok) throw await upstreamError(lease);
    const allowed = await lease.json();
    if (allowed !== true) return {step:context.step,reason:allowed === false ? 'ORDER_COOLDOWN' : context.reason};

    const { syncLateSallaOrders } = await import('./salla-late-orders.js');
    context.signal = AbortSignal.timeout(2400);
    context.step = 'salla_token_load';
    context.reason = 'TOKEN_LOAD_FAILED';
    const accessToken = await autoRefreshSallaToken({context});
    if (!accessToken) return {step:context.step,reason:context.reason};
    const merchantId = context.merchantId || process.env.SALLA_MERCHANT_ID;
    if (!merchantId) return {step:'salla_token_load',reason:'MERCHANT_MISSING'};
    context.step = 'salla_fetch_order';
    context.reason = 'ORDER_LIST_FAILED';
    const fetcher = (url, options) => fetch(url, { ...options, signal:context.signal });
    const synced = await syncLateSallaOrders({accessToken,merchantId,reference:orderNumber,fetcher,context});
    const status = synced.results[0]?.status;
    if (status === 'not_found') {
      if (misses.size >= 1000) misses.delete(misses.keys().next().value);
      misses.set(keyHash,Date.now()+60000);
      return {status};
    }
    return {step:context.step,reason:status === 'failed' ? context.reason : 'ORDER_NOT_VISIBLE',error:context.error,reread:true};
  } catch (error) {
    return {step:context.step,reason:context.reason,error};
  }
}

export async function recoverSallaLookup({ request, db, orderNumber, readOrder, log = lookupDiagnostics() }) {
  const oauthConfigured = process.env.SALLA_CLIENT_ID && process.env.SALLA_CLIENT_SECRET;
  const staticConfigured = process.env.SALLA_ACCESS_TOKEN && process.env.SALLA_MERCHANT_ID;
  if (!process.env.SALLA_WEBHOOK_SECRET || !(oauthConfigured || staticConfigured)) {
    if (!process.env.SALLA_WEBHOOK_SECRET && !oauthConfigured && !staticConfigured && !process.env.SALLA_ACCESS_TOKEN) return {status:'disabled'};
    log('salla_token_load','SALLA_CONFIG_INCOMPLETE');
    return {status:'disabled'};
  }
  const unavailable = (reason,error,step='supabase_lookup') => {
    log(step,reason,error);
    return {status:'unavailable'};
  };
  const keyHash = createHmac('sha256',process.env.SALLA_WEBHOOK_SECRET).update(orderNumber).digest('hex');
  if (misses.get(keyHash) > Date.now()) return {status:'not_found'};
  misses.delete(keyHash);
  if (Date.now() < openUntil) return unavailable('SALLA_CIRCUIT_OPEN',null,'salla_fetch_order');
  openUntil = 0;
  let reason = 'CLIENT_GUARD_FAILED';
  try {
    if (!process.env.DEVICE_BINDING_SECRET) return unavailable('GUARD_SECRET_MISSING');
    if (!trustedClientIp(request)) return unavailable('CLIENT_IP_MISSING');
    const allowed = await takePublicRateLimit({db,request,scope:'salla_lookup_backfill',limit:3,windowSeconds:60,strict:true});
    if (allowed !== true) return unavailable(allowed === false ? 'CLIENT_RATE_LIMIT' : reason);

    // Share only the sync outcome. Each portal reads its own projection.
    if (!pending.has(keyHash)) {
      pending.set(keyHash,synchronize(db,keyHash,orderNumber,log).then(recordOutcome).finally(()=>pending.delete(keyHash)));
    }
    const result = await pending.get(keyHash);
    if (result.status === 'not_found') return result;
    if (result.reread || result.reason === 'ORDER_COOLDOWN') {
      reason = 'ORDER_REREAD_FAILED';
      const order = await readOrder();
      if (order) return {order};
    }
    return unavailable(result.reason,result.error,result.step);
  } catch (error) {
    return unavailable(reason,error);
  }
}

export function sallaLookupUnavailable(response) {
  return response.status(503).setHeader('Retry-After',String(retrySeconds)).json({
    code:'SALLA_UNAVAILABLE',
    message:'تعذّرت مزامنة الطلب مؤقتًا. نرجو إعادة المحاولة بعد نصف دقيقة.',
  });
}
