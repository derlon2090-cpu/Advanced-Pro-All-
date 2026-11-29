export const expiryFields = 'order_number,product_name,status,starts_at,expires_at,renewal_url,referral_code';

export function isSubscriptionExpired(order, now = Date.now()) {
  return order?.status === 'expired' || Boolean(order?.expires_at && Date.parse(order.expires_at) <= now);
}

function httpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

export async function sendSubscriptionExpired(response, order, db) {
  const [store, referrals] = await Promise.all([
    db('system_settings?select=renewal_store_url&singleton=eq.true&limit=1')
      .then(result => result.ok ? result.json() : []).catch(() => []),
    order.id && order.referral_code
      ? db('referral_rewards?select=id&referrer_order_id=eq.' + encodeURIComponent(order.id) + '&limit=1')
        .then(result => result.ok ? result.json() : []).catch(() => [])
      : [],
  ]);
  return response.status(410).setHeader('Cache-Control', 'private, no-store').json({
    code: 'SUBSCRIPTION_EXPIRED',
    order_number: order.order_number ?? null,
    product_title: order.product_name ?? null,
    activated_at: order.starts_at ?? null,
    expires_at: order.expires_at ?? null,
    renewal_url: httpsUrl(order.renewal_url) || httpsUrl(store[0]?.renewal_store_url) || httpsUrl(process.env.PUBLIC_STORE_URL),
    referral_code: referrals.length ? order.referral_code : null,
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
