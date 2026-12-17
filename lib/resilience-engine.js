import { createHmac } from 'node:crypto';
import { autoRefreshSallaToken, getSallaAccessToken, sallaConnectionStatus } from './salla-oauth.js';
import { loadSallaOrderItems } from './salla-order-items.js';

const PLAYBOOKS = Object.freeze({
  ORDER_NOT_FOUND: ['لم نعثر على الطلب بعد', 'تحقق من رقم الطلب كما يظهر في سلة، ثم أعد المحاولة.', 'verify_order'],
  SALLA_SYNC_PENDING: ['طلبك قيد المزامنة', 'نعمل على جلب حالة الدفع وتجهيز الطلب تلقائيًا.', 'retry'],
  DEVICE_MISMATCH: ['هذا الجهاز غير مطابق', 'لأمان اشتراكك، يلزم استخدام الجهاز الموثق أو طلب مراجعة من الدعم.', 'support'],
  TRANSFER_LIMIT_EXHAUSTED: ['اكتمل عدد مرات النقل', 'وصل طلبك إلى الحد المسموح لنقل الجهاز.', 'support'],
  RATE_LIMITED: ['حماية مؤقتة للاستعلام', 'يرجى الانتظار قليلًا قبل إعادة المحاولة.', 'retry'],
  UPSTREAM_TIMEOUT: ['تأخر الاتصال بالخدمة', 'نعيد المحاولة تلقائيًا. يمكنك المحاولة مجددًا بعد لحظات.', 'retry'],
  VAULT_LOCKED: ['الخزنة مقفلة مؤقتًا', 'أكمل التحقق المطلوب من جهازك الموثق لعرض البيانات.', 'verify_device'],
  FROZEN_VIOLATION: ['الوصول موقوف للمراجعة', 'يلزم التواصل مع الدعم لمراجعة حالة الطلب.', 'support'],
});

export function explainPortalIssue(code, context = {}) {
  const entry = PLAYBOOKS[code] || PLAYBOOKS.UPSTREAM_TIMEOUT;
  const orderNumber = typeof context.orderNumber === 'string' && /^\d{1,30}$/.test(context.orderNumber) ? context.orderNumber : null;
  const supportNumber = String(process.env.SUPPORT_WHATSAPP_NUMBER || '').replace(/\D/g, '');
  const nextAction = entry[2] === 'support' && supportNumber
    ? { type: 'support', url: `https://wa.me/${supportNumber}?text=${encodeURIComponent(orderNumber ? `أحتاج مساعدة بخصوص الطلب ${orderNumber}` : 'أحتاج مساعدة بخصوص طلبي')}` }
    : { type: entry[2] };
  return { code: PLAYBOOKS[code] ? code : 'UPSTREAM_TIMEOUT', title: entry[0], explanation: entry[1], nextAction };
}

export async function enrichPortalIssue(code, context = {}, { fetcher = fetch } = {}) {
  const local = explainPortalIssue(code, context);
  const key = process.env.OPENAI_API_KEY || process.env.DEEPSEEK_API_KEY;
  if (!key) return local;
  const openai = Boolean(process.env.OPENAI_API_KEY);
  try {
    const controller = new AbortController();
    let timer;
    const deadline = new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')); }, 2500); });
    const response = await Promise.race([fetcher(openai ? 'https://api.openai.com/v1/chat/completions' : 'https://api.deepseek.com/chat/completions', {
      method: 'POST', signal: controller.signal,
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: openai ? 'gpt-4o-mini' : 'deepseek-chat', max_tokens: 100,
        messages: [{ role: 'system', content: 'أعد صياغة الشرح التالي بالعربية في جملة واحدة مطمئنة. لا تضف حقائق أو تعليمات جديدة.' },
          { role: 'user', content: `${local.title}: ${local.explanation}` }] }),
    }), deadline]).finally(() => clearTimeout(timer));
    if (!response.ok) return local;
    const phrase = (await response.json())?.choices?.[0]?.message?.content;
    return typeof phrase === 'string' && phrase.length <= 300 && !/[@]|\+?\d{9,}|(?:api[_-]?key|token|password)/i.test(phrase)
      ? { ...local, explanation: phrase.trim() } : local;
  } catch { return local; }
}

export async function runOperationalRecovery({ type, orderNumber, db, fetcher = fetch, ingest, tokenProvider = getSallaAccessToken, refreshToken = autoRefreshSallaToken } = {}) {
  if (type === 'device_mismatch' || type === 'frozen_violation') return { recovered: false, blocked: true };
  if (type === 'expired_reauth_sessions') {
    if (typeof db !== 'function') return { recovered: false };
    const now = new Date().toISOString();
    const result = await db(`service_reauth_sessions?closed_at=is.null&expires_at=lt.${encodeURIComponent(now)}`, { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ closed_at: now }) });
    if (!result.ok) return { recovered: false };
    const sessions = await result.json();
    for (const session of sessions) await db('audit_logs', { method: 'POST', body: JSON.stringify({ actor_type: 'system', action: 'auto_recovery', entity_type: 'order', entity_id: session.order_id, metadata: { operation: 'close_expired_reauth_session', session_id: session.id } }) }).catch(() => null);
    return { recovered: true, count: sessions.length };
  }
  if (type !== 'salla_order_lookup' || !/^\d{1,30}$/.test(String(orderNumber || ''))) return { recovered:false };
  if (!process.env.SALLA_WEBHOOK_SECRET) return { recovered:false, reason:'unavailable' };
  let token;
  try { token = await tokenProvider(); } catch { return { recovered:false, reason:'unavailable' }; }
  if (!token) return { recovered:false, reason:'unavailable' };
  let refreshed = false;
  const request = async url => {
    let result = await fetcher(url, { headers:{ authorization:`Bearer ${token}`, accept:'application/json' }, signal:AbortSignal.timeout(5000) });
    if (result.status === 401 && !refreshed) {
      refreshed = true;
      token = await refreshToken({ force:true });
      if (!token) return result;
      result = await fetcher(url, { headers:{ authorization:`Bearer ${token}`, accept:'application/json' }, signal:AbortSignal.timeout(5000) });
    }
    return result;
  };
  const matches = order => [order?.reference_id,order?.number,order?.id].some(value => String(value ?? '') === String(orderNumber));
  let order;
  try {
    const listed = await request(`https://api.salla.dev/admin/v2/orders?reference_id=${encodeURIComponent(orderNumber)}&per_page=10`);
    const summaries = listed.ok ? (await listed.json())?.data : null;
    const candidate = Array.isArray(summaries) ? summaries.find(matches) : null;
    // Salla receipts can show either reference_id or the numeric order ID.
    const detailId = candidate?.id || orderNumber;
    const detailed = await request(`https://api.salla.dev/admin/v2/orders/${encodeURIComponent(detailId)}`);
    if (!detailed.ok) {
      if (detailed.status === 404 && listed.ok) return { recovered:false, reason:'not_found' };
      return { recovered:false, reason:'unavailable' };
    }
    const payload = await detailed.json();
    order = payload?.data?.order || payload?.data;
    if (!order || !matches(order)) return { recovered:false, reason:listed.ok ? 'not_found' : 'unavailable' };
  } catch { return { recovered:false, reason:'unavailable' }; }
  const slug = value => String(value?.slug || value?.value || (typeof value === 'string' ? value : '')).toLowerCase();
  const payment = slug(order.payment_status) || slug(order.payment?.status) || slug(order.status);
  if (!['paid','completed'].includes(payment)) return { recovered:false, reason:'not_paid' };
  if (!Array.isArray(order.items) || !order.items.length) {
    order.items = await loadSallaOrderItems(order.id, { accessToken:token, fetcher }).catch(() => []);
  }
  if (!order.items.length && !order.product) return { recovered:false, reason:'sync_pending' };
  const canonicalNumber = String(order.reference_id || order.number || order.id);
  const recoveredResult = recovered => ({ recovered, ...(recovered && canonicalNumber !== String(orderNumber) ? { canonicalNumber } : {}) });
  if (ingest) return recoveredResult(Boolean(await ingest(order)));
  const merchant = await sallaConnectionStatus().catch(() => ({}));
  const merchantId = order.merchant?.id || order.merchant_id || merchant.merchantId || process.env.SALLA_MERCHANT_ID;
  if (!merchantId) return { recovered:false, reason:'sync_pending' };
  try {
    const { default:webhook } = await import('../api/webhooks/salla.js');
    const raw = JSON.stringify({ event:'order.payment.updated', merchant:{ id:merchantId }, data:order });
    const signature = createHmac('sha256', process.env.SALLA_WEBHOOK_SECRET).update(raw).digest('hex');
    const response = { status(value) { this.statusCode=value; return this; }, json(value) { this.body=value; return this; } };
    await webhook({ method:'POST', body:raw, headers:{ 'x-salla-signature':signature, 'x-salla-event-id':`on-demand:${order.id}:order.payment.updated` } }, response);
    return response.statusCode === 200 && response.body?.accepted
      ? recoveredResult(true) : { recovered:false, reason:'sync_pending' };
  } catch { return { recovered:false, reason:'sync_pending' }; }
}
