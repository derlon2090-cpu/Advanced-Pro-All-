import { awaitingFulfillment } from './order-state.js';
import { staticErrorMessage } from './static-error-messages.js';

export const expiryFields = 'order_number,product_name,status,payment_status,starts_at,expires_at,renewal_url,referral_code';

export function isSubscriptionExpired(order, now = Date.now()) {
  const seats = Array.isArray(order?.account_assignments) ? order.account_assignments : order?.account_assignments ? [order.account_assignments] : [];
  return order?.status === 'expired' || order?.status === 'refunded' || order?.payment_status === 'refunded' || Boolean(order?.expires_at && !awaitingFulfillment(order) && Date.parse(order.expires_at) <= now)
    || seats.some(seat => !seat.released_at && (seat.status === 'expired' || seat.status === 'revoked'
      || Boolean(seat.customer_expires_at && Date.parse(seat.customer_expires_at) <= now)));
}

function httpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

// Resolve the current renewal SKU even for purchases made before it existed.
export async function crunchyrollRenewalUrl(db,mode) {
  const query=new URLSearchParams({select:'renewal_scope,renewal_url,salla_product_url',
    service_type:'eq.crunchyroll',portal_type:'eq.crunchyroll',renewal_scope:'not.is.null'});
  const products=await db('salla_product_mappings?'+query).then(r=>r.ok?r.json():[]).catch(()=>[]);
  if(!Array.isArray(products))return null;
  for(const scope of [mode,'both']){
    if(!scope)continue;
    const product=products.find(p=>p.renewal_scope===scope);
    const link=httpsUrl(product?.renewal_url)||httpsUrl(product?.salla_product_url);
    if(link)return link;
  }
  return null;
}

export async function sendSubscriptionExpired(response, order, db) {
  const crunchyroll = order.service_type === 'crunchyroll';
  const [store, referrals, reservation, explanation] = await Promise.all([
    db('system_settings?select=renewal_store_url' + (crunchyroll ? ',support_whatsapp' : '') + '&singleton=eq.true&limit=1')
      .then(result => result.ok ? result.json() : []).catch(() => []),
    order.id && order.referral_code
      ? db('referral_rewards?select=id&referrer_order_id=eq.' + encodeURIComponent(order.id) + '&limit=1')
        .then(result => result.ok ? result.json() : []).catch(() => [])
      : [],
    crunchyroll && order.id
      ? db('rpc/crunchyroll_reserved_seat', { method:'POST', body:JSON.stringify({p_order_id:order.id}) })
        .then(result=>result.ok?result.json():null).catch(()=>null)
      : null,
    staticErrorMessage({ code: 'SUBSCRIPTION_EXPIRED' }),
    crunchyroll && order.id
      ? db('rpc/mark_expired_crunchyroll_seat', { method:'POST', body:JSON.stringify({p_order_id:order.id}) }).catch(()=>null)
      : null,
  ]);
  const renewalUrl = httpsUrl(order.renewal_url) || httpsUrl(store[0]?.renewal_store_url) || httpsUrl(process.env.PUBLIC_STORE_URL);
  return response.status(410).setHeader('Cache-Control', 'private, no-store').json({
    code: 'SUBSCRIPTION_EXPIRED',
    ...(order.archived ? {archived:true, server_now:new Date().toISOString()} : {}),
    status: order.status === 'refunded' || order.payment_status === 'refunded' ? 'refunded' : 'subscription_expired',
    explanation,
    order_number: order.order_number ?? null,
    product_title: order.product_name ?? null,
    activated_at: order.starts_at ?? null,
    expires_at: order.expires_at ?? null,
    renewal_url: renewalUrl,
    renewalUrl,
    referral_code: referrals.length ? order.referral_code : null,
    ...(crunchyroll ? {
      server_now:new Date().toISOString(),
      seat_reserved_until:reservation?.reserved_until || null,
      support_whatsapp:String(process.env.PUBLIC_SUPPORT_WHATSAPP || store[0]?.support_whatsapp || '').replace(/\D/g,'').slice(0,20) || null,
    } : {}),
  });
}

export function sendAdministrativeOrderBlock(response, order) {
  if (order?.status === 'suspended') {
    response.status(403).setHeader('Cache-Control', 'private, no-store').json({
      code: 'ORDER_SUSPENDED',
      message: 'هذا الطلب موقوف مؤقتًا للمراجعة. تواصل مع الدعم.',
    });
    return true;
  }
  if (order?.status === 'cancelled') {
    response.status(410).setHeader('Cache-Control', 'private, no-store').json({
      code: 'ORDER_CANCELLED',
      message: 'أُلغي هذا الطلب. تواصل مع الدعم لمعرفة التفاصيل.',
    });
    return true;
  }
  return false;
}
