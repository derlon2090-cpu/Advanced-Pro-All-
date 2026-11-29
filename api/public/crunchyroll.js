import { allowVerification } from '../../lib/verification-burst.js';
import { expiryFields, isSubscriptionExpired, sendSubscriptionExpired } from '../../lib/subscription-expiry.js';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { normalizeOrderNumber } from '../../lib/order-number.js';
import { decryptSensitivePayload } from '../../lib/account-credentials.js';
import { blockForMaintenance } from '../../lib/maintenance-mode.js';
import { isCrunchyrollOrder, portalForOrder, wrongProductMessage } from '../../lib/service-product.js';
import { inspectBinding } from '../../lib/device-binding.js';
import { browserLoginBlockedResponse, classifyOfficialAppClient } from '../../lib/official-app-policy.js';
import { enforceOrderEnumeration } from '../../lib/order-enumeration.js';
import { adminOrderPreview } from '../../lib/admin-order-preview.js';
import { activeCooldown, sendCooldown, strikeAndRespond } from '../../lib/security-strikes.js';

const buckets = new Map();
const clientIp = request => String(request.headers['x-forwarded-for'] || request.headers['x-real-ip'] || 'unknown').split(',')[0].trim().slice(0, 128);
const allowed = (request, limit, windowMs = 60_000) => {
  const now = Date.now(), key = `${clientIp(request)}:${request.query?._route || 'portal'}`;
  const recent = (buckets.get(key) || []).filter(time => now - time < windowMs);
  if (recent.length >= limit) { buckets.set(key, recent); return false; }
  recent.push(now); buckets.set(key, recent); return true;
};
const config = () => ({ url: process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY });
const db = (path, options = {}) => {
  const { url, key } = config();
  return fetch(`${url}/rest/v1/${path}`, { ...options, headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(options.headers || {}) } });
};
const cleanToken = value => /^[a-zA-Z0-9_-]{16,128}$/.test(String(value || '')) ? String(value) : null;
const secret = () => process.env.DEVICE_DNA_SECRET || process.env.ENCRYPTION_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
const deviceSession = (request, orderId) => {
  const cookie = String(request.headers.cookie || '').split(';').map(part => part.trim()).find(part => part.startsWith('ap_device='));
  if (!cookie || !secret()) return null;
  const parts = decodeURIComponent(cookie.slice('ap_device='.length)).split('.');
  if (parts.length !== 4) return null;
  const [sessionOrderId, physicalHash, expires, supplied] = parts;
  if (sessionOrderId !== orderId || !/^[a-f0-9]{64}$/.test(physicalHash) || Number(expires) <= Math.floor(Date.now() / 1000)) return null;
  const expected = createHmac('sha256', secret()).update(`${sessionOrderId}.${physicalHash}.${expires}`).digest('hex');
  return supplied.length === expected.length && timingSafeEqual(Buffer.from(supplied), Buffer.from(expected)) ? { physicalHash } : null;
};
const cleanText = (value, max = 800) => String(value || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const safeApprovalUrl = value => {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' && /(^|\.)crunchyroll\.com$/i.test(url.hostname) ? url.toString() : null;
  } catch { return null; }
};

async function findOrderByToken(token) {
  const params = new URLSearchParams({
    select: 'id,service_type,payment_status,cooldown_until,security_strikes,acknowledged_at,tracking_token,locked_device_name,locked_device_fingerprint_hash,device_bind_token_hash,locked_browser_fingerprint_hash,locked_browser_family,locked_os_name,account_assignments(email_account_id,email_accounts(account_mode)),' + expiryFields,
    tracking_token: `eq.${token}`,
    limit: '1',
  });
  const result = await db(`orders?${params}`);
  return result.ok ? (await result.json())[0] || null : null;
}

async function handleStartReauth(request, response) {
  if (request.method !== 'POST') return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
  if (!allowed(request, 1, 8000)) return response.status(429).setHeader('Retry-After', '8').json({ message: 'لحماية الحساب، انتظر 8 ثوانٍ قبل إعادة الطلب.' });
  const token = cleanToken(request.body?.token);
  if (!token) return response.status(400).json({ message: 'رابط الطلب غير صالح.' });
  const order = await findOrderByToken(token);
  if (!order || !isCrunchyrollOrder(order)) return response.status(404).json({ message: 'لم يتم العثور على اشتراك كرانشي رول.' });
  if (isSubscriptionExpired(order)) return sendSubscriptionExpired(response, order, db);
  if (!order.acknowledged_at) return response.status(403).json({ message: 'يجب الموافقة على إقرار الضمان أولًا.' });
  if (activeCooldown(order)) return sendCooldown(response, order);
  const binding = inspectBinding(request, order);
  if (!binding.ok) return strikeAndRespond({ db, response, order, reason:'DEVICE_MISMATCH', metadata:{ portal:'crunchyroll', endpoint:'start-reauth' }, fallback:()=>response.status(403).json({ code: binding.code || 'DEVICE_MISMATCH', message: 'هذا الاشتراك مربوط بمتصفح وجهاز آخر.', trustedDevice: order.locked_device_name || 'الجهاز الموثّق' }) });
  const assignment = order.account_assignments?.[0], accountId = assignment?.email_account_id;
  const account = Array.isArray(assignment?.email_accounts) ? assignment.email_accounts[0] : assignment?.email_accounts;
  const isPrivate = account?.account_mode === 'private';
  if (!accountId) return response.status(409).json({ message: 'الحساب ما زال قيد التجهيز.' });
  if (!isPrivate) {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const attempts = await db(`service_reauth_sessions?select=id&order_id=eq.${encodeURIComponent(order.id)}&started_at=gte.${encodeURIComponent(since)}`);
    if (!attempts.ok) return response.status(502).json({ message: 'تعذر فتح نافذة إعادة الدخول.' });
    if ((await attempts.json()).length >= 3) return response.status(429).json({ code: 'REAUTH_LIMIT', message: 'تم بلوغ الحد اليومي لإعادة الدخول. تواصل مع الدعم إذا استمرت المشكلة.' });
    const mutexSince = new Date(Date.now() - 2 * 60 * 1000).toISOString();
    const mutex = await db(`service_reauth_sessions?select=id&email_account_id=eq.${encodeURIComponent(accountId)}&order_id=neq.${encodeURIComponent(order.id)}&started_at=gte.${encodeURIComponent(mutexSince)}&closed_at=is.null&limit=1`);
    if (!mutex.ok) return response.status(502).json({ message: 'تعذر التحقق من نافذة الموافقة.' });
    if ((await mutex.json()).length) return response.status(409).setHeader('Retry-After', '30').json({ code: 'REAUTH_BUSY', message: 'يوجد طلب موافقة جارٍ حاليًا على هذا الحساب، انتظر 30 ثانية ثم اضغط مجددًا.' });
  }
  const startedAt = new Date(), expiresAt = new Date(startedAt.getTime() + 10 * 60 * 1000);
  const created = await db('service_reauth_sessions', { method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ order_id: order.id, email_account_id: accountId, service_type: 'crunchyroll', started_at: startedAt.toISOString(), expires_at: expiresAt.toISOString() }) });
  if (!created.ok) return response.status(502).json({ message: 'تعذر بدء محاولة إعادة الدخول.' });
  return response.status(201).setHeader('Cache-Control', 'private, no-store').json({ ok: true, accountMode: isPrivate ? 'private' : 'shared', unlimitedReauth: isPrivate, startedAt: startedAt.toISOString(), expiresAt: expiresAt.toISOString(), watermark: `#${order.order_number} • ${String(order.locked_device_fingerprint_hash || '').slice(0, 6).toUpperCase()}` });
}

async function handleAccess(request, response) {
  if (request.method !== 'POST') return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
  if (!allowed(request, 12)) return response.status(429).setHeader('Retry-After', '60').json({ message: 'طلبات كثيرة، حاول بعد دقيقة.' });
  const orderNumber = normalizeOrderNumber(request.body?.orderNumber || request.body?.order_number);
  if (!/^\d{1,30}$/.test(orderNumber)) return response.status(400).json({ message: 'أدخل رقم الطلب بالأرقام فقط.' });
  if (await adminOrderPreview(request, response, db, { or: `(order_number.eq.${orderNumber},order_number.eq.#${orderNumber})` })) return;
  if (!await enforceOrderEnumeration({ request, response, db, orderNumber })) return;
  const query = new URLSearchParams({
    select: 'id,tracking_token,service_type,payment_status,' + expiryFields,
    or: `(order_number.eq.${orderNumber},order_number.eq.#${orderNumber})`,
    order: 'tracking_token.desc.nullslast,id.asc',
    limit: '1',
  });
  const result = await db(`orders?${query}`);
  if (!result.ok) return response.status(502).json({ message: 'تعذر التحقق من الطلب حاليًا.' });
  const [order] = await result.json();
  if (!order) return response.status(404).json({ message: 'رقم الطلب غير مسجل في البوابة. تأكد من الرقم الموجود في فاتورتك وحاول مجددًا.' });
  if (isSubscriptionExpired(order)) return sendSubscriptionExpired(response, order, db);
  if (!isCrunchyrollOrder(order)) return response.status(409).json({ message: wrongProductMessage(order, 'Crunchyroll'), redirectTo: portalForOrder(order) });
  if (String(order.payment_status).toLowerCase() !== 'paid') return response.status(403).json({ message: 'الطلب غير مدفوع أو لم يكتمل بعد.' });
  if (order.status === 'suspended_security') return response.status(403).json({ message: 'الوصول موقوف للمراجعة الأمنية. تواصل مع الدعم.' });
  if (!order.tracking_token) return response.status(409).json({ code: 'ORDER_PREPARING', message: 'طلبك مسجل وقيد التجهيز. حاول مجددًا بعد قليل لعرض حالة التسليم.' });
  const portal = process.env.CR_PORTAL_URL || process.env.CRUNCHYROLL_PORTAL_URL || process.env.PUBLIC_CRUNCHYROLL_PORTAL_URL || 'https://anime.advpro.app';
  return response.status(200).setHeader('Cache-Control', 'private, no-store').json({ token: order.tracking_token, redirectTo: `${portal.replace(/\/$/, '')}/${encodeURIComponent(order.tracking_token)}` });
}

async function handleMessages(request, response) {
  if (request.method !== 'GET') return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
  if (!allowed(request, 1, 8000)) return response.status(429).setHeader('Retry-After', '8').json({ message: 'لحماية الرسائل، انتظر 8 ثوانٍ قبل إعادة الطلب.' });
  const token = cleanToken(request.query?.token);
  if (!token) return response.status(400).json({ message: 'رابط الطلب غير صالح.' });
  const order = await findOrderByToken(token);
  if (!order) return response.status(404).json({ message: 'لم يتم العثور على اشتراك كرانشي رول.' });
  if (isSubscriptionExpired(order)) return sendSubscriptionExpired(response, order, db);
  if (!isCrunchyrollOrder(order)) return response.status(409).json({ message: wrongProductMessage(order, 'Crunchyroll'), redirectTo: portalForOrder(order) });
  if (!order.acknowledged_at) return response.status(403).json({ message: 'يجب الموافقة على إقرار الضمان أولًا.' });
  if (activeCooldown(order)) return sendCooldown(response, order);
  const binding = inspectBinding(request, order);
  if (!binding.ok) return strikeAndRespond({ db, response, order, reason:'DEVICE_MISMATCH', metadata:{ portal:'crunchyroll', endpoint:'messages' }, fallback:()=>response.status(403).json({ code: binding.code || 'DEVICE_MISMATCH', message: 'هذا الاشتراك مربوط بمتصفح وجهاز آخر.' }) });
  const assignment = order.account_assignments?.[0], accountId = assignment?.email_account_id;
  if (!accountId) return response.status(200).json({ messages: [], featured: null });
  const sessions = await db(`service_reauth_sessions?select=started_at,expires_at&order_id=eq.${encodeURIComponent(order.id)}&expires_at=gt.${encodeURIComponent(new Date().toISOString())}&closed_at=is.null&order=started_at.desc&limit=1`);
  const [session] = sessions.ok ? await sessions.json() : [];
  if (!session) return response.status(409).json({ code: 'REAUTH_REQUIRED', message: 'اضغط «تم تسجيل خروجي» لفتح نافذة الموافقة الحية.' });
  const query = new URLSearchParams({ select: 'id,received_at,encrypted_payload', email_account_id: `eq.${accountId}`, received_at: `gte.${session.started_at}`, expires_at: `gt.${new Date().toISOString()}`, order: 'received_at.desc', limit: '5' });
  const result = await db(`crunchyroll_mailbox_messages?${query}`);
  if (!result.ok) return response.status(502).json({ message: 'تعذر تحميل الرسائل.' });
  const messages = (await result.json()).map(row => {
    const payload = decryptSensitivePayload(row.encrypted_payload) || {};
    const client = classifyOfficialAppClient(payload);
    const browserBlocked = payload.browserBlocked === true || client.browserBlocked;
    return {
      id: row.id,
      receivedAt: row.received_at,
      subject: cleanText(payload.subject, 180) || 'رسالة من Crunchyroll',
      snippet: cleanText(payload.snippet, 500),
      code: browserBlocked ? null : (/^\d{4,8}$/.test(String(payload.code || '')) ? String(payload.code) : null),
      approvalUrl: browserBlocked ? null : safeApprovalUrl(payload.approvalUrl),
      deviceLabel: cleanText(payload.deviceLabel, 100) || null,
      device: cleanText(payload.device, 40) || null,
      browser: cleanText(payload.browser, 40) || null,
      clientAgent: cleanText(payload.clientAgent || client.clientAgent, 80) || null,
      clientType: browserBlocked ? 'browser' : cleanText(payload.clientType || client.type, 30),
      browserBlocked,
    };
  });
  const blockedMessage = messages.find(item => item.browserBlocked);
  if (blockedMessage) {
    await db('audit_logs', { method: 'POST', body: JSON.stringify({ actor_type: 'system', action: 'crunchyroll_browser_approval_blocked', entity_type: 'order', entity_id: order.id, metadata: { client_agent: blockedMessage.clientAgent } }) }).catch(() => null);
    return strikeAndRespond({ db, response, order, reason:'BROWSER_LOGIN_BLOCKED', metadata:{ portal:'crunchyroll', client_agent:blockedMessage.clientAgent }, fallback:()=>response.status(403).setHeader('Cache-Control', 'private, no-store').json({ ...browserLoginBlockedResponse, clientAgent: blockedMessage.clientAgent, messages: messages.map(({ approvalUrl, code, ...item }) => item), featured: null }) });
  }
  const featuredMessage = messages.find(item => item.code || item.approvalUrl);
  const account = Array.isArray(assignment.email_accounts) ? assignment.email_accounts[0] : assignment.email_accounts;
  if (!await allowVerification({ db, response, order, account, deliveryId: featuredMessage?.id ?? null, countRepeat: Boolean(featuredMessage && request.query?.extract === '1') })) return;
  if (isSubscriptionExpired(order)) return sendSubscriptionExpired(response, order, db);
  const featured = featuredMessage ? { code: featuredMessage.code, approvalUrl: featuredMessage.approvalUrl, receivedAt: featuredMessage.receivedAt } : null;
  return response.status(200).setHeader('Cache-Control', 'private, no-store').json({ messages, featured, serverTime: new Date().toISOString() });
}

export default async function handler(request, response) {
  if (await blockForMaintenance(request, response)) return;
  const host=String(request.headers.host||'').split(':')[0].toLowerCase();
  if(host.endsWith('.advpro.app')&&host!=='anime.advpro.app')return response.status(403).json({code:'PORTAL_HOST_MISMATCH',message:'هذا المسار مخصص لبوابة الأنمي فقط.'});
  const { url, key } = config();
  if (!url || !key || !secret()) return response.status(503).json({ message: 'خدمة بوابة كرانشي رول غير متاحة مؤقتًا.' });
  if (request.query?._route === 'messages') return handleMessages(request, response);
  if (request.query?._route === 'start-reauth') return handleStartReauth(request, response);
  return handleAccess(request, response);
}
