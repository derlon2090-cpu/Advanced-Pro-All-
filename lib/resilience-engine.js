import { createHmac } from 'node:crypto';
import { autoRefreshSallaToken, getSallaAccessToken } from './salla-oauth.js';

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

export async function runOperationalRecovery({ type, orderNumber, db, fetcher = fetch, ingest } = {}) {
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
  if (type !== 'salla_order_lookup' || !/^\d{1,30}$/.test(String(orderNumber || '')) || !process.env.SALLA_WEBHOOK_SECRET) return { recovered: false };
  let token = await getSallaAccessToken();
  if (!token) return { recovered: false };
  const request = url => fetcher(url, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' }, signal: AbortSignal.timeout(2500) });
  const listUrl = `https://api.salla.dev/admin/v2/orders?reference_id=${encodeURIComponent(orderNumber)}&per_page=1`;
  let result = await request(listUrl);
  let refreshed = false;
  if (result.status === 401) { token = await autoRefreshSallaToken({ force: true }); refreshed = true; result = await request(listUrl); }
  if (!result.ok) return { recovered: false };
  const candidate = (await result.json())?.data?.[0];
  if (!candidate?.id || String(candidate.reference_id || candidate.number || candidate.id) !== String(orderNumber)) return { recovered: false };
  result = await request(`https://api.salla.dev/admin/v2/orders/${encodeURIComponent(candidate.id)}`);
  if (result.status === 401 && !refreshed) { token = await autoRefreshSallaToken({ force: true }); result = await request(`https://api.salla.dev/admin/v2/orders/${encodeURIComponent(candidate.id)}`); }
  if (!result.ok) return { recovered: false };
  const order = (await result.json())?.data;
  if (!order || String(order.reference_id || order.number || order.id) !== String(orderNumber)) return { recovered: false };
  const payment = String(order.payment_status?.slug || order.payment_status || order.payment?.status?.slug || '').toLowerCase();
  if (!['paid', 'completed'].includes(payment)) return { recovered: false };
  if (ingest) return { recovered: Boolean(await ingest(order)) };
  const { default: webhook } = await import('../api/webhooks/salla.js');
  const raw = JSON.stringify({ event: 'order.payment.updated', merchant: { id: order.merchant?.id || order.merchant_id || process.env.SALLA_MERCHANT_ID }, data: order });
  const signature = createHmac('sha256', process.env.SALLA_WEBHOOK_SECRET).update(raw).digest('hex');
  const response = { status(value) { this.statusCode = value; return this; }, json(value) { this.body = value; return this; } };
  await webhook({ method: 'POST', body: raw, headers: { 'x-salla-signature': signature, 'x-salla-event-id': `on-demand:${order.id}:order.payment.updated` } }, response);
  return { recovered: response.statusCode === 200 && Boolean(response.body?.accepted) };
}
