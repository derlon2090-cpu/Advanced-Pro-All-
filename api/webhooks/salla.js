import { syncSallaReviews, reviewTokenValid } from '../../lib/salla-review-sync.js';
import { recordRewardUse } from '../../lib/invite-reward.js';
import { sallaCustomerPhone } from '../../lib/salla-order-phone.js';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { insertUnknownSallaProduct, serviceFromProduct } from '../../lib/salla-products.js';
import { subscriptionDays, termDates, sallaTimestamp } from '../../lib/salla-term.js';
import { htmlEscape, sendOperationalEmail } from '../../lib/operational-email.js';
import { servicePortalUrl } from '../../lib/service-portal.js';
import { exchangeSallaAuthorizationCode, saveSallaTokens } from '../../lib/salla-oauth.js';
import { productPortal, portalLink } from '../../lib/portal-routing.js';
import { loadSallaOrderItems } from '../../lib/salla-order-items.js';
import { parseCrunchyrollProduct } from '../../lib/crunchyroll-product-parser.js';
import { lookupDiagnostics, upstreamError } from '../../lib/lookup-diagnostics.js';

export const config = { api: { bodyParser: false } };

const json = (response, status, body) => response.status(status).json(body);
export const acceptsSallaOrder = (orderStatus, explicitPaymentStatus) => explicitPaymentStatus
  ? ['paid','completed'].includes(explicitPaymentStatus)
  : ['paid','completed'].includes(orderStatus);
const textFields = fields => Object.fromEntries(Object.entries(fields).flatMap(([key,value]) => {
  if (typeof value !== 'string' && typeof value !== 'number') return [];
  const clean = String(value).trim().slice(0, 500);
  return clean ? [[key, clean]] : [];
}));

export function sallaCustomerSnapshot(order) {
  const customer = order.customer || {};
  const address = [customer.address,order.shipments?.[0]?.ship_to,order.shipping_address,order.shipping?.address]
    .reduce((fields, source) => ({...fields,...(typeof source === 'string' ? {address:source} :
      Object.fromEntries(Object.entries(source || {}).filter(([,value])=>value != null && value !== '')))}), {});
  const email = String(customer.email || order.customer_email || '').trim().toLowerCase();
  return textFields({
    id: customer.id || order.customer_id,
    name: customer.name || [customer.first_name, customer.last_name].filter(Boolean).join(' '),
    phone: sallaCustomerPhone(customer) || order.customer_phone,
    email: /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ? email : null,
    city: address.city?.name || address.city || customer.city?.name || customer.city,
    country: address.country?.name || address.country || customer.country?.name || customer.country,
    country_code: address.country_code || customer.country_code,
    district: address.district?.name || address.district || address.block,
    street: address.street || address.street_number,
    address: (typeof address === 'string' ? address : null) || address.shipping_address || address.address_line || address.address,
    building: address.building_number,
    postal_code: address.postal_code || address.zip_code,
    short_address: address.short_address || address.national_address?.short_address,
  });
}
const supabaseUrl = () => process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabase = (path, options = {}) => fetch(`${supabaseUrl()}/rest/v1/${path}`, {
  ...options,
  headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`, 'content-type': 'application/json', ...(options.headers || {}) },
});
async function productMapping(productId) {
  if (!productId) return null;
  const params = new URLSearchParams({ select: 'service_type,duration_days,has_warranty,warranty_days,acknowledgment_text,renewal_url,salla_product_url,renewal_discount_code,portal_type,tier_type', salla_product_id: `eq.${productId}`, limit: '1' });
  const response = await supabase(`salla_product_mappings?${params}`);
  if (!response.ok) throw await upstreamError(response);
  return (await response.json())[0] || null;
}
async function assignmentPaused() {
  const response = await supabase('system_settings?select=auto_assignment_paused&singleton=eq.true&limit=1');
  if (!response.ok) return false;
  return Boolean((await response.json())[0]?.auto_assignment_paused);
}
async function sendWhatsApp({ phone, orderNumber, portalLinks, referralCode }) {
  if (!process.env.WHATSAPP_API_URL || !process.env.WHATSAPP_API_TOKEN || !phone || !portalLinks.length) return false;
  const portal = portalLinks.join('\n'), referral = referralCode ? `https://advpro.app/?ref=${encodeURIComponent(referralCode)}` : '';
  const message = `أهلاً بك في بوابة أدفانسد برو ✨\nرقم طلبك: ${orderNumber}\nبوابة خدمتك: ${portal}${referral ? `\nرابط دعوتك: ${referral}` : ''}\nتنبيه: الاشتراك مخصص لجهاز ومتصفح واحد.`;
  const response = await fetch(process.env.WHATSAPP_API_URL, {
    method: 'POST', headers: { authorization: `Bearer ${process.env.WHATSAPP_API_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ to: phone, message }),
  });
  return response.ok;
}
async function sendOnboardingEmail({ email, name, orderNumber, portalLinks, referralCode }) {
  if (!email || !portalLinks.length) return false;
  const portal=portalLinks.join('\n'),referral=referralCode?`https://advpro.app/?ref=${encodeURIComponent(referralCode)}`:null;
  const portalHtml=portalLinks.map(link=>`<p><a style="display:inline-block;background:#ea580c;color:white;padding:12px 18px;border-radius:10px;text-decoration:none" href="${htmlEscape(link)}">فتح بوابة خدمتك</a></p>`).join('');
  await sendOperationalEmail({to:email,subject:`تم تفعيل طلبك #${orderNumber} فورًا`,html:`<div dir="rtl" style="background:#07152b;color:#f8fafc;padding:26px;border-radius:18px"><h2 style="color:#fb923c">أهلًا ${htmlEscape(name||'عميلنا العزيز')} ✨</h2><p>تم تسكين وتفعيل طلبك <strong>#${htmlEscape(orderNumber)}</strong> آليًا.</p>${portalHtml}${referral?`<p>ابدأ دعوة أصدقائك: <a style="color:#fb923c" href="${htmlEscape(referral)}">${htmlEscape(referral)}</a></p>`:''}</div>`,text:`تم تفعيل طلبك #${orderNumber}. بوابة خدمتك: ${portal}${referral?`\nرابط دعوتك: ${referral}`:''}`});
  return true;
}
async function rawPayload(request) {
  if (typeof request.body === 'string' || Buffer.isBuffer(request.body)) {
    const body = Buffer.from(request.body);
    if (body.length > 1024 * 1024) throw new Error('Payload too large');
    return body;
  }
  // A parsed object cannot reproduce the bytes Salla signed.
  if (request.body !== undefined) throw new Error('Raw webhook body is required');
  let length = 0;
  const chunks = [];
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk);
    length += buffer.length;
    if (length > 1024 * 1024) throw new Error('Payload too large');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}
function signatureValid(request, body) {
  const secret = process.env.SALLA_WEBHOOK_SECRET;
  if (!secret) return false;
  const supplied = request.headers['x-salla-signature'] || request.headers['x-webhook-signature'] || '';
  if (typeof supplied !== 'string' || !/^[0-9a-f]{64}$/i.test(supplied)) return false;
  const expected = createHmac('sha256', secret).update(body).digest();
  return timingSafeEqual(Buffer.from(supplied, 'hex'), expected);
}
function tokenValid(request) {
  const secret = process.env.SALLA_WEBHOOK_SECRET;
  const header = request.headers['x-salla-token'] || request.headers.authorization;
  if (!secret || typeof header !== 'string') return false;
  const actual = Buffer.from(header), expected = Buffer.from(secret);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
function testWebhook(payload, event) {
  const order = payload.data?.order || payload.data || payload.order || payload;
  const marked = payload.test === true || payload.is_test === true || payload.data?.test === true || payload.data?.is_test === true ||
    ['test', 'webhook.test', 'app.test', 'test.webhook'].includes(String(event || '').toLowerCase());
  return marked && !order?.number && !order?.reference_id;
}

export async function handler(request, response, sync = {}) {
  const log = sync.context?.log || lookupDiagnostics();
  const sqlFailure = async (stage,result) => {
    const error = result ? await upstreamError(result) : undefined;
    if (sync.context) Object.assign(sync.context,{reason:stage,error});
    log('supabase_upsert',stage,error);
  };
  const unavailable = (step,reason,error) => {
    log(step,reason);
    return json(response,503,{error});
  };
  if (request.method === 'GET' && request.query?._route === 'oauth-callback') {
    const configuredState = process.env.SALLA_OAUTH_STATE;
    if (!configuredState || configuredState.length < 32) return unavailable('salla_token_load','OAUTH_STATE_MISSING','OAuth state is not configured');
    const code = String(request.query?.code || '');
    if (!code || code.length > 2048) return json(response, 400, { error:'Missing authorization code' });
    const supplied = Buffer.from(String(request.query?.state || '')), expected = Buffer.from(configuredState);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return json(response, 403, { error:'Invalid OAuth state' });
    try {
      await exchangeSallaAuthorizationCode(code, process.env.SALLA_REDIRECT_URI || 'https://advpro.app/api/salla/callback');
      response.setHeader('Cache-Control', 'no-store');
      return response.redirect(302, 'https://waleed.advpro.app/?salla=connected');
    } catch (error) {
      log('salla_token_load','OAUTH_CALLBACK_FAILED',error);
      return json(response, 502, { error:'تعذر إكمال ربط سلة. تحقق من إعدادات التطبيق وحاول مجددًا.' });
    }
  }
  if (request.method !== 'POST') return json(response, 405, { error: 'Method not allowed' });
  if (!process.env.SALLA_WEBHOOK_SECRET) return unavailable('salla_token_load','WEBHOOK_SECRET_MISSING','Webhook secret is not configured');
  let raw;
  try { raw = await rawPayload(request); } catch { return json(response, 400, { error: 'Invalid webhook body' }); }
  const reviewOnly = reviewTokenValid(request);
  if (!reviewOnly && !signatureValid(request, raw) && !tokenValid(request)) {
    const headers = request.headers;
    const reason = headers['x-salla-signature'] || headers['x-webhook-signature'] ? 'WEBHOOK_SIGNATURE_MISMATCH'
      : headers['x-salla-token'] ? 'WEBHOOK_TOKEN_MISMATCH'
      : /^Bearer /i.test(headers.authorization || '') ? 'WEBHOOK_BEARER_UNEXPECTED'
      : headers.authorization ? 'WEBHOOK_AUTHORIZATION_MISMATCH' : 'WEBHOOK_AUTH_HEADER_MISSING';
    log('salla_token_load',reason);
    return json(response, 401, { error: 'Invalid signature or token' });
  }
  let payload;
  try { payload = JSON.parse(raw.toString('utf8')); } catch { return json(response, 400, { error: 'Invalid JSON' }); }
  if (!payload || typeof payload !== 'object') return json(response, 400, { error: 'Invalid webhook body' });
  const event = payload.event || payload.type || request.headers['x-salla-event'];
  if (testWebhook(payload, event)) return json(response, 200, { accepted: true, test: true });
  if (!supabaseUrl() || !process.env.SUPABASE_SERVICE_ROLE_KEY) return unavailable('supabase_upsert','ENV_MISSING','Server is not configured');
  if (reviewOnly && event !== 'review.added') return json(response,403,{accepted:false});
  if (event === 'review.added') {
    if (payload.test === true || payload.is_test === true || payload.data?.test === true || payload.data?.is_test === true) {
      return json(response, 200, {accepted:true, test:true});
    }
    const merchant = payload.merchant?.id ?? payload.merchant;
    const {status} = await syncSallaReviews({merchant, event:payload.data || {}});
    return json(response, status, {accepted:status === 200});
  }
  if (event === 'app.store.authorize') {
    const merchant = String(payload.merchant?.id || payload.merchant || '');
    const token = payload.data;
    if (!process.env.SALLA_MERCHANT_ID) return unavailable('salla_token_load','MERCHANT_MISSING','Store configuration required');
    if (merchant !== process.env.SALLA_MERCHANT_ID) return json(response,403,{accepted:false});
    if (!['access_token','refresh_token'].every(key=>typeof token?.[key]==='string' && token[key].trim())
        || !(Number(token.expires) > Date.now()/1000)) return json(response,400,{accepted:false});
    try {
      await saveSallaTokens(token,{merchant:{id:merchant}});
      return json(response,200,{accepted:true});
    } catch (error) {
      log('supabase_upsert','AUTHORIZATION_SAVE_FAILED',error);
      return json(response,502,{accepted:false});
    }
  }
  if (!['order.created', 'order.updated', 'order.status.updated', 'order.payment.updated', 'order.shipping.address.updated', 'order.products.updated', 'order.coupon.updated', 'order.cancelled', 'order.refunded'].includes(event)) return json(response, 202, { ignored: true });
  const order = payload.data?.order ? {...payload.data, ...payload.data.order} : payload.data || payload.order || payload;
  const merchantId = String(payload.merchant?.id || (['string','number'].includes(typeof payload.merchant) ? payload.merchant : '') || order.merchant_id || process.env.SALLA_MERCHANT_ID || '');
  if (process.env.SALLA_MERCHANT_ID && merchantId !== process.env.SALLA_MERCHANT_ID) return json(response,403,{accepted:false});
  if (!merchantId || !order.id) return json(response, 400, { error: 'Missing merchant or order identifier' });
  const payloadHash = createHash('sha256').update(raw).digest('hex');
  // If Salla omits an event id, identical signed bytes still map to one receipt.
  // Distinct updates for the same order keep distinct hashes.
  const eventId = String(request.headers['x-salla-event-id'] || payload.event_id || payloadHash);
  const retryableFailure = async (stage, result, message) => {
    await sqlFailure(stage,result);
    const released=await supabase(`processed_webhook_events?provider=eq.salla&event_id=eq.${encodeURIComponent(eventId)}`,{method:'DELETE'}).catch(()=>null);
    if (!released?.ok) log('supabase_upsert','RELEASE_CLAIM_FAILED',null,released?.status);
    return json(response,502,{error:message});
  };
  const claim=await supabase('processed_webhook_events',{method:'POST',headers:{Prefer:'return=representation'},body:JSON.stringify({provider:'salla',event_id:eventId,event_type:event,payload_hash:payloadHash})});
  // A prior delivery can fail after recording its receipt. The mutations below deduplicate independently.
  if (!claim.ok && claim.status !== 409) { await sqlFailure('replay_claim',claim); return json(response,502,{error:'Webhook idempotency check failed'}); }
  if (claim.status === 409) return json(response, 200, { accepted: true, duplicate: true });
  try {
    return await processOrder();
  } catch (error) {
    log('supabase_upsert','ORDER_PROCESSING_FAILED',error);
    return retryableFailure('order_processing',null,'Order processing failed');
  }
  async function processOrder() {
  const couponUsed=String(order.coupon?.code||order.coupon_code||'').trim().toUpperCase();
  if(couponUsed&&event==='order.coupon.updated')await supabase(`referral_coupons?code=eq.${encodeURIComponent(couponUsed)}`,{method:'PATCH',body:JSON.stringify({status:'used',used_at:new Date().toISOString()})}).catch(()=>null);
  const statusSlug = status => String(status?.slug || status?.value || (typeof status === 'string' ? status : '')).toLowerCase();
  const orderStatus = statusSlug(order.status || payload.data?.status);
  const explicitPaymentStatus = statusSlug(order.payment_status) || statusSlug(order.payment?.status);
  const paymentStatus = explicitPaymentStatus || orderStatus;
  const revokedStatus = event === 'order.refunded' || [orderStatus, paymentStatus].includes('refunded') ? 'refunded'
    : event === 'order.cancelled' || [orderStatus, paymentStatus].some(status => ['cancelled','canceled'].includes(status)) ? 'cancelled' : null;
  const paid = acceptsSallaOrder(orderStatus, explicitPaymentStatus);
  if(paid && !revokedStatus) await recordRewardUse(supabase,order);
  let loadedItems = false;
  if (sync.context?.poll && !order.items?.length && !order.product && !revokedStatus) {
    loadedItems = true;
    order.items = await loadSallaOrderItems(order.id,sync);
    if (!order.items.length) sync.context.retryItems = true;
  }
  const mappings = new Map();
  const findMapping = async id => {
    if (!id) return null;
    if (!mappings.has(id)) mappings.set(id,await productMapping(id));
    return mappings.get(id);
  };
  const candidates = Array.isArray(order.items) && order.items.length ? order.items : [order.product ? {product:order.product} : {}];
  let firstItem = candidates[0], firstMapping = null;
  if (!revokedStatus) for (const candidate of candidates) {
    const id = String(candidate.product?.id || candidate.product_id || candidate.sku || candidate.product?.sku || '');
    const mapping = await findMapping(id);
    if (candidate === candidates[0] || productPortal(candidate,mapping).portal_type !== 'none') {
      firstItem = candidate;
      firstMapping = mapping;
      if (productPortal(candidate,mapping).portal_type !== 'none') break;
    }
  }
  const firstProduct = firstItem.product?.name || firstItem.name || order.product_name || '';
  let selectedDays = subscriptionDays(firstItem) || subscriptionDays({name:firstProduct});
  if (!selectedDays && !loadedItems && !revokedStatus && /على\s*[اإ]يميلك/.test(firstProduct)) {
    const details = await loadSallaOrderItems(order.id,sync);
    const exact = details.find(i=>i.id && String(i.id)===String(firstItem.id))
      || details.find(i=>(i.product?.name || i.name)===firstProduct);
    selectedDays = subscriptionDays(exact || (details.length===1 ? details[0] : undefined));
    if (sync.context && !details.length) sync.context.retryItems=true;
  }
  // Never substitute a payment/status event timestamp for the original order date.
  const original = payload.data?.order || order;
  const orderedAt = sallaTimestamp(sync.context?.orderedAt) ?? sallaTimestamp(original.date) ?? sallaTimestamp(original.created_at);
  const orderCreated = orderedAt === null ? null : new Date(orderedAt).toISOString();
  const snapshotSaved = await supabase('rpc/record_salla_order_snapshot', {
    method:'POST',
    body:JSON.stringify({
      p_merchant_id:merchantId, p_order_id:String(order.id),
      p_order_number:String(order.reference_id || order.number || order.id), p_status:orderStatus,
      p_customer:{...sallaCustomerSnapshot(order), ...(orderCreated && {order_created_at:orderCreated})}, p_product:firstProduct,
      p_service:firstMapping?.service_type || serviceFromProduct(firstProduct,firstItem.product?.sku || firstItem.sku),
      p_portal:firstProduct || firstMapping ? productPortal(firstItem,firstMapping).portal_type : 'main',
    }),
  }).catch(() => null);
  if (!snapshotSaved?.ok) {
    const problem = snapshotSaved ? await snapshotSaved.clone().json().catch(() => ({})) : {};
    if (!(paid || revokedStatus) || problem.code !== 'PGRST202') {
      return retryableFailure('order_snapshot', snapshotSaved, 'Order snapshot failed');
    }
    // Existing paid-order provisioning can run while the new RPC is being deployed.
    await sqlFailure('order_snapshot_migration_pending', snapshotSaved);
  }
  // Pending snapshots do not yet run the paid-order provisioning RPC.
  const pendingDays = selectedDays || firstMapping?.duration_days;
  if ((!paid || sync.context?.history) && !revokedStatus && pendingDays && snapshotSaved?.ok &&
      ['pending','under_review','in_progress','processing','received','preparing'].includes(orderStatus)) {
    const id = await snapshotSaved.json();
    if (id) {
      const plan = await supabase('orders?id=eq.' + encodeURIComponent(id) + '&payment_status=eq.pending&status=eq.received', {
        method:'PATCH', body:JSON.stringify({
          duration_days:pendingDays, has_warranty:firstMapping?.has_warranty !== false,
          warranty_days:firstMapping?.has_warranty === false ? 0 : firstMapping?.warranty_days || pendingDays,
        }),
      });
      if (!plan.ok) return retryableFailure('snapshot_plan',plan,'Order plan unavailable');
    }
  }
  if (sync.context?.history) {
    if (!snapshotSaved?.ok) return retryableFailure('history_snapshot',null,'Snapshot unavailable');
    if (sync.context.retryItems) return retryableFailure('history_items',null,'Items unavailable');
    if (!revokedStatus && ['completed','delivered'].includes(orderStatus)) {
      const days = selectedDays || firstMapping?.duration_days;
      const dates = termDates(sync.context.orderedAt,days,firstMapping?.has_warranty===false ? 0 : firstMapping?.warranty_days || days);
      const savedId = await snapshotSaved.json();
      if (savedId && sync.context.orderedAt) {
        const patched = await supabase(`orders?id=eq.${encodeURIComponent(savedId)}&payment_status=eq.pending&status=eq.received&expires_at=is.null`,
          {method:'PATCH',body:JSON.stringify(dates || {starts_at:sync.context.orderedAt})});
        if (!patched.ok) return retryableFailure('history_dates',patched,'Dates unavailable');
      }
    }
    return json(response,200,{accepted:true,saved:true});
  }
  if(revokedStatus){
    if (!order.id) return json(response, 400, { error: 'Missing order identifier' });
    const revoked=await supabase('rpc/loyalty_revoke_salla_order',{method:'POST',body:JSON.stringify({p_salla_order_id:String(order.id),p_payment_status:revokedStatus})});
    if(!revoked.ok)return retryableFailure('revoke',revoked,'Order revocation failed');
    const [result]=await revoked.json();
    if(result?.order_id)await supabase('admin_notifications?on_conflict=dedupe_key',{method:'POST',headers:{Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify({dedupe_key:`salla-revoked:${result.order_id}`,category:'orders',severity:'warning',title:'أُلغي طلب من سلة وحُرر مقعده',message:`تم إلغاء وصول الطلب ${order.reference_id||order.number||order.id} وتحرير التسكين تلقائيًا.`,source:'salla_webhook',entity_type:'order',entity_id:result.order_id,action_tab:'dossiers',action_ref_id:result.order_id,is_read:false,read_at:null,updated_at:new Date().toISOString()})}).catch(()=>null);
    return json(response,200,{accepted:true,revoked:Boolean(result?.order_id),released:Boolean(result?.released)});
  }
  if (!paid) return json(response, 200, { accepted:true, saved:true, paymentPending:true });
  let items = Array.isArray(order.items) ? order.items : [];
  if (!items.length) items = await loadSallaOrderItems(order.id,sync);
  if (!items.length && order.product) items = [{ product: order.product, quantity: order.quantity }];
  if (!items.length) return retryableFailure('order_items',null,'Order saved; order items unavailable');
  let productAutoAdded = false;
  const routedItems = [];
  for (const [index, orderItem] of items.entries()) {
    const synced = await insertUnknownSallaProduct(supabase, orderItem).catch(() => null);
    productAutoAdded = Boolean(synced?.inserted) || productAutoAdded;
    const productId = String(orderItem?.product?.id || orderItem?.product_id || orderItem?.sku || orderItem?.product?.sku || orderItem?.id || '');
    const mapping = await findMapping(productId);
    const portal = productPortal(orderItem, mapping);
    routedItems.push({ item_key: String(orderItem?.id || `${productId || 'item'}:${index}`), salla_order_item_id: orderItem?.id ? String(orderItem.id) : null,
      salla_product_id: productId || null, ...portal, mapping, orderItem });
  }
  const primary = routedItems.find(entry => entry.portal_type !== 'none') || routedItems[0];
  const item = primary?.orderItem || {};
  const productName = item.product?.name || item.name || order.product_name || '';
  const productId = String(item.product?.id || item.product_id || item.id || item.sku || order.product_id || order.sku || '');
  const mapping = primary?.mapping || null;
  const crunch = primary?.portal_type === 'crunchyroll' ? parseCrunchyrollProduct(item, mapping) : null;
  const inferredDays = subscriptionDays(item) || (productName===firstProduct ? selectedDays : null);
  const fallbackDuration = inferredDays || crunch?.duration_days || mapping?.duration_days || 30;
  const serviceType = mapping?.service_type || serviceFromProduct(productName);
  const args = {
    p_event_id: eventId,
    p_merchant_id: merchantId,
    p_store_name: payload.merchant?.name || payload.store?.name || 'Salla', p_order_id: String(order.id),
    p_order_number: String(order.reference_id || order.number || order.id), p_customer_id: String(order.customer?.id || order.customer_id || 'unknown'),
    p_customer_name: order.customer?.name || [order.customer?.first_name, order.customer?.last_name].filter(Boolean).join(' '), p_customer_phone: sallaCustomerPhone(order.customer) || String(order.customer_phone || ''),
    p_product_name: productName, p_service_type: serviceType,
    p_duration_days: fallbackDuration,
    p_has_warranty: mapping?.has_warranty !== false,
    p_warranty_days: mapping?.has_warranty === false ? 0 : (mapping?.warranty_days || fallbackDuration),
    p_acknowledgment_text: mapping?.acknowledgment_text || null,
    p_items: items.map((entry, index) => ({
      // The ingestion RPC uses the first item's portal metadata before allocating inventory.
      // Keep the actual item IDs and quantities in order for the loyalty ledger.
      ...(index===0 && crunch && {portal_product_id:primary.salla_product_id,requested_account_mode:crunch.requested_account_mode}),
      payment_confirmed: ['paid','completed'].includes(explicitPaymentStatus) || (!explicitPaymentStatus && orderStatus === 'paid'),
      ordered_at: orderCreated,
      id: String(entry?.product?.id || entry?.product_id || entry?.id || entry?.sku || (index === 0 ? productId : '')) || null,
      title: String(entry?.product?.name || entry?.name || productName).slice(0, 250),
      quantity: Math.max(1, Math.trunc(Number(entry?.quantity) || 1)),
    })),
  };
  if (!args.p_merchant_id || !args.p_order_id) return json(response, 400, { error: 'Missing merchant or order identifier' });
  const ingest = await supabase('rpc/loyalty_ingest_salla_order', { method: 'POST', body: JSON.stringify(args) });
  if (!ingest.ok) return retryableFailure('ingest',ingest,'Order ingestion failed');
  const createdOrderId = await ingest.json();
  let orderId = createdOrderId;
  if (!orderId) {
    const existing = await supabase(`orders?select=id,payment_status&salla_order_id=eq.${encodeURIComponent(args.p_order_id)}&limit=1`);
    if (!existing.ok) return retryableFailure('existing_order',existing,'Order lookup failed');
    const [savedOrder] = await existing.json();
    if (['cancelled','refunded'].includes(savedOrder?.payment_status)) {
      return json(response, 200, { accepted:true, revoked:true });
    }
    orderId = savedOrder?.id;
  }
  if (!orderId) return retryableFailure('stored_order',null,'Order was not stored');
  const routeSaved = await supabase(`orders?id=eq.${encodeURIComponent(orderId)}`, { method: 'PATCH',
    body: JSON.stringify({ reference_id: args.p_order_number, salla_reference_id: args.p_order_number,
      portal_type: primary?.portal_type || 'none', portal_url: primary?.portal_url || null,
      ...(createdOrderId && !crunch && !['completed','delivered','تم التنفيذ'].includes(orderStatus) && termDates(sync.context?.orderedAt || order.date || order.created_at,args.p_duration_days,args.p_warranty_days)),
      ...(crunch && { tier_type: crunch.tier_type, requested_account_mode: crunch.requested_account_mode, duration_days: fallbackDuration }) }) });
  if (!routeSaved.ok) return retryableFailure('routing',routeSaved,'Order portal routing failed');
  for (const routed of routedItems) {
    const saved = await supabase('salla_order_portal_items?on_conflict=order_id,item_key', {
      method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates' },
      body: JSON.stringify({ order_id: orderId, item_key: routed.item_key, salla_order_item_id: routed.salla_order_item_id,
        salla_product_id: routed.salla_product_id, portal_type: routed.portal_type, portal_url: routed.portal_url }),
    });
    if (!saved.ok) return retryableFailure('item_routing',saved,'Order item routing failed');
  }
  // The merchant adds links in Salla manually. Local routing and provisioning
  // require no order write scope, and never imply external delivery.
  if (!createdOrderId) return json(response, 200, { accepted: true, duplicate: true });
  if (primary?.portal_type === 'none') return json(response, 200, { accepted: true, noPortalProduct: true });
  const portalLinks = [...new Set(routedItems.map(entry => portalLink(entry.portal_type, args.p_order_number)).filter(Boolean))];
  const customerEmail = String(order.customer?.email || order.customer_email || '').trim().toLowerCase();
  if (mapping?.renewal_url || mapping?.salla_product_url || mapping?.renewal_discount_code || customerEmail) {
    await supabase(`orders?id=eq.${encodeURIComponent(orderId)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        renewal_url: mapping?.renewal_url || mapping?.salla_product_url || null,
        renewal_discount_code: String(mapping?.renewal_discount_code || '').trim().slice(0, 80) || null,
        customer_email: /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(customerEmail) ? customerEmail : null,
        updated_at: new Date().toISOString(),
      }),
    });
  }
  if (await assignmentPaused()) return json(response, 200, { accepted: true, assigned: false, pendingAssignment: true, paused: true });
  const assigned = await supabase(primary?.portal_type === 'crunchyroll' ? 'rpc/allocate_best_slot' : 'rpc/assign_order_to_available_account', { method: 'POST', body: JSON.stringify({ p_order_id: orderId }) });
  if (!assigned.ok) return retryableFailure('assignment', assigned, 'Assignment failed');
  const assignmentPayload = await assigned.json();
  const result = Array.isArray(assignmentPayload) ? assignmentPayload[0] : assignmentPayload;
  const wasAssigned = Boolean(result?.assigned);
  let whatsappSent=false,emailSent=false;
  if(wasAssigned){
    const now=new Date().toISOString();
    const capacityResult=await supabase(`admin_capacity_radar?select=available_slots&service_type=eq.${encodeURIComponent(args.p_service_type)}&limit=1`).catch(()=>null);
    const [capacity]=capacityResult?.ok?await capacityResult.json():[];
    if(capacity && Number(capacity.available_slots)<3){
      const alert=`مخزون ${args.p_service_type}: بقي ${Math.max(0,Number(capacity.available_slots))} مقاعد جاهزة بعد تسكين الطلب.`;
      await supabase('admin_notifications?on_conflict=dedupe_key',{method:'POST',headers:{Prefer:'resolution=merge-duplicates'},body:JSON.stringify({dedupe_key:`low-seats:${args.p_service_type}:${new Date().toISOString().slice(0,10)}`,category:'inventory',severity:'warning',title:'انخفاض المقاعد الجاهزة',message:alert,source:'salla_webhook',action_tab:'accounts',is_read:false})}).catch(()=>null);
      if(process.env.EXECUTIVE_DIGEST_EMAIL)await sendOperationalEmail({to:process.env.EXECUTIVE_DIGEST_EMAIL,subject:'تنبيه انخفاض المقاعد الجاهزة',text:alert,html:`<p dir="rtl">${htmlEscape(alert)}</p>`}).catch(()=>null);
    }
    await supabase(`orders?id=eq.${encodeURIComponent(orderId)}`,{method:'PATCH',body:JSON.stringify({auto_provisioned_at:now,provisioning_source:'salla_webhook',updated_at:now})});
    const onboarding=await supabase(`orders?id=eq.${encodeURIComponent(orderId)}&onboarding_sent_at=is.null`,{method:'PATCH',headers:{Prefer:'return=representation'},body:JSON.stringify({onboarding_sent_at:now})});
    const [fresh]=onboarding.ok?await onboarding.json():[];
    if(fresh){
      whatsappSent=await sendWhatsApp({phone:args.p_customer_phone,orderNumber:args.p_order_number,portalLinks,referralCode:fresh.ref_code}).catch(()=>false);
      emailSent=await sendOnboardingEmail({email:fresh.reminder_email || customerEmail,name:args.p_customer_name,orderNumber:args.p_order_number,portalLinks,referralCode:fresh.ref_code}).catch(()=>false);
    }
  }
  return json(response, 200, { accepted: true, assigned: wasAssigned, pendingAssignment: !wasAssigned, awaitingRestock:Boolean(result?.awaitingRestock), isRenewal:Boolean(result?.isRenewal), productMappingUsed: Boolean(mapping), productAutoAdded, whatsappSent, emailSent, portalUrl:wasAssigned?servicePortalUrl(args.p_service_type,result?.tracking_token):null });
  }
}

// Vercel's Node request helper parses JSON before a legacy handler sees it.
// The Web Request entry point preserves the exact bytes Salla signed.
export default {
  async fetch(request) {
    const url = new URL(request.url);
    const length = Number(request.headers.get('content-length') || 0);
    if (length > 1024 * 1024) return Response.json({ error:'Invalid webhook body' }, { status:413 });
    let body;
    if (request.method === 'POST') {
      body = Buffer.from(await request.arrayBuffer());
      if (body.length > 1024 * 1024) return Response.json({ error:'Invalid webhook body' }, { status:413 });
    }
    const headers = new Headers({ 'content-type':'application/json' });
    let status = 200, value = null;
    const response = {
      status(code) { status = code; return this; },
      setHeader(name, item) { headers.set(name, item); return this; },
      json(item) { value = JSON.stringify(item); return this; },
      redirect(code, destination) { status = code; headers.set('location',destination); value = ''; return this; },
    };
    await handler({ method:request.method, query:Object.fromEntries(url.searchParams),
      headers:Object.fromEntries(request.headers), body }, response);
    return new Response(value, { status, headers });
  },
};
