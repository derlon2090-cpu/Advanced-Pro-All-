import { signedOrderBinding } from './device-binding.js';
import { reviewInput } from './order-engagement.js';
import { trustedClientIp } from './shared-rate-limit.js';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { normalizeLoyaltyOrder, normalizeLoyaltyPhone } from './loyalty-login-input.js';
export { normalizeLoyaltyPhone } from './loyalty-login-input.js';
import { servicePortalUrl } from './service-portal.js';
import { buildSallaCouponPayload, issueReferralCoupon } from './salla-referral-coupons.js';
import { getSallaAccessToken } from './salla-oauth.js';

const sessionAge = 7 * 86400;
const sessionCookieName = 'advpro_loyalty_session';
const sessionCookie = (value, age = sessionAge) => `${sessionCookieName}=${encodeURIComponent(value)}; Path=/; Domain=.advpro.app; Max-Age=${age}; HttpOnly; Secure; SameSite=Lax`;
const cookieSession = request => String(request.headers?.cookie || '').split(';').map(part => part.trim())
  .find(part => part.startsWith(sessionCookieName + '='))?.slice(sessionCookieName.length + 1);
const sallaBase = 'https://api.salla.dev/admin/v2';
const usable = ['active', 'delivered', 'follow_up_complete'];
const reviewable = [...usable, 'expired', 'suspended', 'suspended_security'];
export const isUuid = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const secret = () => process.env.CUSTOMER_HUB_SESSION_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY;
const sign = value => createHmac('sha256', secret()).update('customer-hub:' + value).digest('base64url');

function issueSession(phone) {
  const body = Buffer.from(JSON.stringify({ phone, exp: Math.floor(Date.now() / 1000) + sessionAge })).toString('base64url');
  return body + '.' + sign(body);
}

function sessionPhone(value) {
  if (typeof value !== 'string' || !/^[\w-]{1,180}\.[\w-]{43}$/.test(value)) return null;
  const [body, signature] = value.split('.');
  if (!timingSafeEqual(Buffer.from(signature), Buffer.from(sign(body)))) return null;
  try {
    const { phone, exp } = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return phone && phone === normalizeLoyaltyPhone(phone) && exp > Date.now() / 1000 ? phone : null;
  } catch { return null; }
}

export async function loyaltyRpc(db, action, params) {
  const result = await db('rpc/loyalty_' + action, { method: 'POST', body: JSON.stringify(params) });
  if (!result.ok) throw new Error('Loyalty database request failed (' + action + ')');
  return result.json();
}

const paid = order => ['paid', 'completed'].includes(order.payment_status);
const active = (order, now) => paid(order) && usable.includes(order.status) && Date.parse(order.expires_at) > now;

export function compensationEligibility(orders, violations, now = Date.now()) {
  const strikes = orders.reduce((total, order) => total + Number(order.security_strikes || 0), 0);
  const count = Math.max(strikes, Number(violations) || 0);
  if (count >= 2 || orders.some(order => order.status === 'suspended_security')) {
    return { status: 'ineligible', reason: 'يوجد حظر أمني أو مخالفات موثقة في سجل الطلبات.' };
  }
  if (count === 1 || orders.some(order => order.customer_device_resets_used > 0)) {
    return { status: 'review_required', reason: 'يتطلب الطلب مراجعة سريعة بسبب مخالفة موثقة أو استخدام فرصة نقل الجهاز.' };
  }
  if (orders.some(order => active(order, now) && order.has_warranty && Date.parse(order.warranty_expires_at) > now)) {
    return { status: 'eligible', reason: 'يوجد اشتراك بضمان سارٍ وسجل خالٍ من المخالفات.' };
  }
  return { status: 'ineligible', reason: 'تتوفر أهلية التعويض الفوري مع اشتراك بضمان سارٍ.' };
}

function https(value) {
  try { const url = new URL(value); return url.protocol === 'https:' ? url.href : null; }
  catch { return null; }
}

function coupon(row) {
  return { id: row.id, coupon_code: row.coupon_code, expiry_date: row.expiry_date, amount: Number(row.amount), points: row.points };
}

function hubPayload(data, loginName) {
  const { orders, settings } = data;
  const now = Date.now();
  const storeUrl = https(settings.store_url || process.env.PUBLIC_STORE_URL) || 'https://salla.sa';
  return {
    customer_name: loginName || orders.find(order => order.customer_name)?.customer_name || 'عميلنا العزيز',
    eligibility: compensationEligibility(orders, data.violations, now),
    total_points: Number(data.total_points),
    membership: {
      ...data.membership,
      level: data.membership.bonus_percent === 25 ? 'platinum' : data.membership.bonus_percent === 15 ? 'gold' : 'silver',
    },
    referral: {
      ...data.referral,
      url: data.referral.code ? 'https://my.advpro.app/?ref=' + encodeURIComponent(data.referral.code) : null,
    },
    pending: data.pending,
    tiers: [...settings.tiers].sort((a, b) => a.points - b.points),
    review_bonus_points: settings.review_bonus,
    ledger: data.ledger,
    coupons: data.coupons.map(coupon),
    store_url: storeUrl,
    orders: orders.map(order => ({
      id: order.id, order_number: order.order_number, product_name: order.product_name,
      expires_at: order.expires_at, earned_points: order.earned_points, status: order.status,
      active: active(order, now), can_review: paid(order) && reviewable.includes(order.status) && !order.reviewed,
      portal_url: active(order, now) && order.tracking_token ? https(servicePortalUrl(order.service_type, order.tracking_token)) : null,
      renewal_url: https(order.renewal_url) || storeUrl,
      days_remaining: Math.max(0, Math.ceil((Date.parse(order.expires_at) - now) / 86400000) || 0),
      payment_status: order.payment_status,
    })),
  };
}

async function salla(endpoint, options = {}) {
  const token = await getSallaAccessToken();
  const response = await fetch(sallaBase + endpoint, {
    ...options,
    signal: AbortSignal.timeout(10000),
    headers: { authorization: 'Bearer ' + token, accept: 'application/json', 'content-type': 'application/json' },
  });
  return { ok: response.ok, status: response.status, data: (await response.json().catch(() => ({}))).data };
}

async function findSallaCustomer(phone) {
  const result = await salla('/customers?keyword=' + phone.slice(-9));
  if (!result.ok || !Array.isArray(result.data)) throw new Error('Salla customer lookup failed');
  const matches = result.data.filter(customer => {
    const mobile = String(customer.mobile ?? '');
    const country = String(customer.mobile_code_country ?? '').replace(/\D/g, '');
    return (!country || country === '966') && normalizeLoyaltyPhone(mobile) === phone;
  });
  return matches.length === 1 && /^[1-9]\d*$/.test(String(matches[0].id)) ? String(matches[0].id) : null;
}

const pendingMessage = 'جارِ التحقق من إصدار الكود. أعد المحاولة من نفس العملية.';

async function redeem(db, phone, body, response) {
  if (!isUuid(body.request_id) || !/^tier-[123]$/.test(body.tier_id)) {
    return response.status(400).json({ message: 'اختر مستوى استبدال صالحًا.' });
  }
  if (!await getSallaAccessToken().catch(() => null)) return response.status(503).json({ message: 'الإصدار من سلة غير متاح حاليًا.' });
  const args = {
    p_phone: phone, p_tier: body.tier_id, p_request: body.request_id,
    p_code: 'ADVLOY-' + randomBytes(12).toString('hex').toUpperCase(), p_claim: randomUUID(), p_customer: null,
  };
  let result = await loyaltyRpc(db, 'reserve', args);
  if (result.code === 'NO_SALLA_CUSTOMER') {
    args.p_customer = await findSallaCustomer(phone);
    if (args.p_customer) result = await loyaltyRpc(db, 'reserve', args);
  }
  const row = result.redemption;
  if (result.code === 'ISSUED') return response.status(200).json({ coupon: coupon(row) });
  if (!['RESERVED', 'RETRY'].includes(result.code)) {
    const messages = {
      BUSY: pendingMessage, INSUFFICIENT: 'رصيد النقاط غير كافٍ لهذا الخصم.',
      NO_SALLA_CUSTOMER: 'يلزم وجود حساب في المتجر مسجّل برقم الجوال نفسه لإصدار الكود.',
      FAILED: 'تعذر إصدار الكود من سلة. يمكنك بدء محاولة جديدة.',
    };
    return response.status(409).json({ code: result.code, message: messages[result.code] || 'تعذر بدء الاستبدال.' });
  }

  const finish = id => loyaltyRpc(db, 'finish', { p_phone: phone, p_request: row.id, p_claim: args.p_claim, p_salla_id: id });
  const matches = external => String(external?.code).toUpperCase() === row.coupon_code;
  let issued;
  if (result.code === 'RETRY') {
    const existing = await salla('/coupons?keyword=' + encodeURIComponent(row.coupon_code));
    if (!existing.ok || !Array.isArray(existing.data)) throw new Error('Salla coupon lookup failed');
    issued = existing.data.find(matches);
  }
  if (!issued) {
    const payload = buildSallaCouponPayload({ code: row.coupon_code, type: 'fixed', amount: row.amount, expiryDays: 30 });
    delete payload.start_date;
    payload.expiry_date = row.expiry_date;
    payload.include_customer_ids = [Number(row.salla_customer_id)];
    const created = await salla('/coupons', { method: 'POST', body: JSON.stringify(payload) });
    if (!created.ok) {
      // An unconfirmed write keeps its reservation and reuses the same Salla code.
      const rejected = [400, 401, 403, 422].includes(created.status);
      if (result.code === 'RESERVED' && [401, 403].includes(created.status) && await finish(null)) {
        return response.status(502).json({ code: 'FAILED', message: 'تعذر إصدار الكود بصلاحيات سلة الحالية.' });
      }
      if (rejected) {
        const check = await salla('/coupons?keyword=' + encodeURIComponent(row.coupon_code));
        if (check.ok && Array.isArray(check.data)) {
          issued = check.data.find(matches);
          if (!issued && await finish(null)) {
            return response.status(502).json({ code: 'FAILED', message: 'رفضت سلة إصدار الكود. بقي رصيدك كما هو.' });
          }
        }
      }
      if (!issued) return response.status(503).json({ message: pendingMessage });
    } else issued = created.data;
  }
  if (!matches(issued) || !issued?.id) return response.status(503).json({ message: pendingMessage });
  if (issued.include_customer_ids === undefined) {
    const detail = await salla('/coupons/' + encodeURIComponent(issued.id));
    if (!detail.ok || !matches(detail.data)) return response.status(503).json({ message: pendingMessage });
    issued = detail.data;
  }
  const customers = issued.include_customer_ids;
  const restricted = Array.isArray(customers) && customers.length === 1 && String(customers[0]) === row.salla_customer_id
    && Number(issued.usage_limit) === 1 && Number(issued.usage_limit_per_user) === 1;
  if (!restricted) {
    const removed = await salla('/coupons/' + encodeURIComponent(issued.id), { method: 'DELETE' });
    if ((!removed.ok && removed.status !== 404) || !await finish(null)) return response.status(503).json({ message: pendingMessage });
    return response.status(502).json({ code: 'FAILED', message: 'تعذر تأكيد قيود استخدام الكود في سلة. بقي رصيدك كما هو.' });
  }
  if (!await finish(String(issued.id))) return response.status(503).json({ message: pendingMessage });
  return response.status(200).json({ coupon: coupon(row) });
}

function requestIpHash(request) {
  const ip = trustedClientIp(request);
  if (!ip) return null;
  const key = process.env.DEVICE_DNA_SECRET || process.env.ENCRYPTION_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || secret();
  return createHmac('sha256', key).update(ip).digest('hex');
}

export async function handleCustomerLoyalty(request, response, db, route) {
  response.setHeader('Cache-Control', 'private, no-store');
  if (request.method !== 'POST') return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
  const body = request.body || {};
  if (route === 'hub' && body.logout === true) {
    response.setHeader('Set-Cookie', sessionCookie('', 0));
    return response.status(200).json({ ok: true });
  }
  if (!secret()) return response.status(503).json({ message: 'بوابة العميل غير متاحة حاليًا.' });
  const token = /^Bearer (.+)$/.exec(request.headers.authorization || '')?.[1];
  const credentialsProvided = route === 'hub' && ['phone', 'customer_phone', 'order_number'].some(key => Object.hasOwn(body, key));
  let phone = credentialsProvided ? null : sessionPhone(token) || sessionPhone(cookieSession(request));
  let loginName;
  let session;
  try {
    if (credentialsProvided) {
      phone = normalizeLoyaltyPhone(body.phone ?? body.customer_phone);
      const orderNumber = normalizeLoyaltyOrder(body.order_number);
      if (!phone) return response.status(400).json({ message: 'أدخل رقم الجوال السعودي المسجّل في الطلب.' });
      if (!orderNumber) return response.status(400).json({ message: 'أدخل رقم الطلب بالأرقام. يمكنك كتابة علامة # معه.' });
      const ipHash = requestIpHash(request);
      if (!ipHash) return response.status(503).json({ message:'تعذّر تشغيل حماية تسجيل الدخول مؤقتًا.' });
      const result = await loyaltyRpc(db, 'login', { p_phone: phone, p_order_number: orderNumber, p_ip_hash: ipHash });
      if (result.code === 'LIMITED') {
        response.setHeader('Retry-After', '900');
        return response.status(429).json({ message: 'تكررت المحاولات. حاول مرة أخرى بعد 15 دقيقة.' });
      }
      if (result.code !== 'OK') return response.status(401).json({ message: 'لم يتطابق رقم الجوال مع رقم الطلب.' });
      loginName = result.name;
      session = issueSession(phone);
    }
    if (!phone) return response.status(401).json({ message: 'انتهت جلسة الولاء. سجّل الدخول مرة أخرى.' });
    if (route === 'hub' && Object.hasOwn(body, 'storefrontCustomerId')) {
      const id = body.storefrontCustomerId;
      if (typeof id !== 'string' || !/^[1-9]\d{0,19}$/.test(id)) return response.status(400).json({ points: null });
      const match = await db('orders?select=id,customers!inner(salla_customer_id)&loyalty_phone=eq.' + encodeURIComponent(phone)
        + '&customers.salla_customer_id=eq.' + id + '&payment_status=in.(paid,completed)&status=neq.cancelled&limit=1');
      if (!match.ok || !(await match.json()).length) return response.status(200).json({ points: null });
      const points = Number(await loyaltyRpc(db, 'balance', { p_phone: phone }));
      return response.status(200).json({ points: Number.isSafeInteger(points) ? points : null });
    }
    if (route === 'claim-referral') {
      const referralCode = String(body.referral_code || '').toUpperCase();
      if (!/^[A-Z0-9]{8,32}$/.test(referralCode)) return response.status(400).json({ message: 'رمز الدعوة غير صالح.' });
      const ipHash = requestIpHash(request);
      if (!ipHash) return response.status(503).json({ message:'تعذّر تشغيل حماية الدعوات مؤقتًا.' });
      const result = await loyaltyRpc(db, 'claim_referral', {
        p_phone: phone, p_code: referralCode, p_ip_hash: ipHash,
      });
      if (result.rewarded && result.milestone_due) {
        await issueReferralCoupon({ referrerOrderId: result.referrer_order_id, milestone: Number(result.milestone_due) }).catch(() => null);
      }
      return response.status(200).json({ rewarded: result.rewarded === true, pending: result.pending === true });
    }
    if (route === 'rate-order') {
      if (!isUuid(body.order_id) || !Number.isInteger(body.rating) || body.rating < 1 || body.rating > 5) {
        return response.status(400).json({ message: 'اختر تقييمًا من نجمة إلى خمس نجوم.' });
      }
      const binding=signedOrderBinding(request,body.order_id);
      if(!binding) return response.status(403).json({message:'افتح الطلب من جهازك الموثّق.'});
      const input=reviewInput(body);
      if(!input) return response.status(400).json({message:'التعليق النصي محدود بـ 240 حرفًا.'});
      const result=await loyaltyRpc(db,'verified_review',{p_phone:phone,p_order:body.order_id,p_binding:binding,...input});
      if(result==='saved') return response.status(200).json({ok:true});
      if(result==='duplicate') return response.status(409).json({message:'سبق تقييم الطلب.'});
      return response.status(403).json({message:'يتاح التقييم من جهاز الطلب بعد 24 ساعة من أول فتح للخزنة.'});
    }
    if (route === 'redeem-points') return await redeem(db, phone, body, response);
    const data = await loyaltyRpc(db, 'hub_details', { p_phone: phone });
    if (!data.orders.length) return response.status(401).json({ message: 'تعذر العثور على طلبات مرتبطة بالجلسة.' });
    response.setHeader('Set-Cookie', sessionCookie(session || issueSession(phone)));
    return response.status(200).json(hubPayload(data, loginName));
  } catch {
    return response.status(503).json({ message: route === 'redeem-points' ? pendingMessage : 'تعذر تحميل بيانات الولاء حاليًا.' });
  }
}
