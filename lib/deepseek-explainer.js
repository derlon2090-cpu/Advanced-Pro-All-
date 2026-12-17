// Server-side only. Never pass request bodies, exceptions, credentials or customer data here.
const ALLOWED = new Set(['ORDER_NOT_FOUND','SALLA_SYNC_PENDING','SALLA_UNAVAILABLE','DEVICE_MISMATCH','TRANSFER_LIMIT_EXHAUSTED','RATE_LIMITED','UPSTREAM_TIMEOUT','VAULT_LOCKED','ADMIN_LOW_SEATS','NO_PORTAL_PRODUCT','WRONG_PORTAL','SUBSCRIPTION_EXPIRED','AWAITING_RESTOCK']);
const CONTEXT_KEYS = new Set(['retryAfterSeconds','remainingTransfers','availableSeats']);
const FALLBACK = Object.freeze({
  ORDER_NOT_FOUND: ['لم نعثر على الطلب بعد','تحقق من رقم الطلب في سلة ثم أعد المحاولة.','تحقق من رقم الطلب'],
  NO_PORTAL_PRODUCT: ['طلبك مسجّل لدينا','هذا المنتج يُسلّم مباشرة عبر قنوات المتجر ولا يحتاج إلى بوابة إلكترونية.','راجع تفاصيل التسليم في المتجر'],
  WRONG_PORTAL: ['طلبك مسجّل في بوابة أخرى','افتح البوابة المناسبة من الرابط المعروض لمتابعة طلبك.','افتح البوابة المناسبة'],
  SUBSCRIPTION_EXPIRED: ['انتهت مدة اشتراكك','بيانات الدخول محجوبة الآن لحماية حسابك. يمكنك تجديد الباقة من رابط المتجر.','جدّد الاشتراك'],
  AWAITING_RESTOCK: ['طلبك مسجّل وجارٍ تجهيزه','تم حفظ طلبك المدفوع، وسيُخصص له أول مقعد مطابق فور إضافة الدفعة الجديدة.','تابع حالة الطلب'],
  SALLA_SYNC_PENDING: ['جارٍ مزامنة طلبك من سلة','يجري ربط الطلب ببوابة التسليم. أعد المحاولة خلال 15 ثانية.','أعد المحاولة'],
  SALLA_UNAVAILABLE: ['اتصال سلة متأخر مؤقتًا','تعذر تأكيد الطلب من سلة الآن؛ هذا لا يعني أن رقم الطلب خاطئ. أعد المحاولة بعد قليل.','أعد المحاولة'],
  DEVICE_MISMATCH: ['الطلب مرتبط بجهاز موثّق آخر','لحماية اشتراكك، استخدم الجهاز الموثّق أو اطلب نقل التوثيق وفق الخطوات المعروضة.','راجع جهازك الموثّق'],
  TRANSFER_LIMIT_EXHAUSTED: ['اكتمل عدد مرات النقل','تواصل مع الدعم لمراجعة نقل الجهاز.','تواصل مع الدعم'],
  RATE_LIMITED: ['تم إيقاف المحاولات مؤقتًا للحماية','انتظر انتهاء العدّاد ثم أعد المحاولة.','انتظر قليلًا'],
  UPSTREAM_TIMEOUT: ['تعذّر إتمام الفحص لحظيًا','واجه الاتصال تأخرًا مؤقتًا. أعد المحاولة بعد قليل.','أعد المحاولة'],
  VAULT_LOCKED: ['الخزنة مقفلة مؤقتًا','أكمل التحقق من جهازك الموثّق لعرض البيانات.','أكمل التحقق'],
  ADMIN_LOW_SEATS: ['المقاعد الجاهزة منخفضة','تحتاج الباقة إلى تعبئة المقاعد الجاهزة.','راجع المخزون'],
});
const SYSTEM_PROMPT = 'أنت مفسّر حالات تشغيلي لأدفانسد برو. اشرح الحالة والخطوة التالية بالعربية في جملتين قصيرتين ومطمئنتين. لا تذكر بيانات شخصية أو تفاصيل داخلية. أعد JSON فقط: {"title":"...","message":"...","actionHint":"..."}';
const cache = new Map();
const TTL = 12 * 60 * 60 * 1000;

export function sanitizeExplanationInput(code, safeContext = {}) {
  const errorCode = ALLOWED.has(code) ? code : 'UPSTREAM_TIMEOUT';
  const context = {};
  if (safeContext && typeof safeContext === 'object' && !Array.isArray(safeContext)) {
    for (const [key, value] of Object.entries(safeContext)) {
      if (!CONTEXT_KEYS.has(key)) continue;
      if (typeof value === 'boolean') context[key] = value;
      else if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 86400) context[key] = value;
    }
  }
  return { error_code: errorCode, context };
}

export async function explainIssueWithDeepSeek({ code, safeContext = {} } = {}, { fetcher = fetch } = {}) {
  const input = sanitizeExplanationInput(code, safeContext);
  const [title, message, actionHint] = FALLBACK[input.error_code];
  const fallback = { title, message, actionHint, source: 'local_fallback' };
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) return fallback;
  const cacheKey = JSON.stringify(input), cached = cache.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.value;
  const controller = new AbortController();
  let timer;
  try {
    const deadline = new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')); }, 2500); });
    const response = await Promise.race([fetcher('https://api.deepseek.com/chat/completions', {
      method: 'POST', signal: controller.signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: 'deepseek-chat', temperature: 0.2, max_tokens: 140,
        response_format: { type: 'json_object' }, messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: JSON.stringify(input) },
        ] }),
    }), deadline]);
    if (!response.ok) return fallback;
    const payload = await Promise.race([response.json(), deadline]);
    const parsed = JSON.parse(payload?.choices?.[0]?.message?.content || '{}');
    const fields = ['title','message','actionHint'];
    if (fields.some(field => typeof parsed[field] !== 'string' || !parsed[field].trim() || parsed[field].length > 240)) return fallback;
    const value = { title: parsed.title.trim(), message: parsed.message.trim(), actionHint: parsed.actionHint.trim(), source: 'deepseek' };
    if (/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|\b(?:\d{1,3}\.){3}\d{1,3}\b|\+?\d{9,}|(?:token|password|stack|api.key)/i.test(JSON.stringify(value))) return fallback;
    cache.set(cacheKey, { value, expires: Date.now() + TTL });
    if (cache.size > 100) cache.delete(cache.keys().next().value);
    return value;
  } catch { return fallback; }
  finally { clearTimeout(timer); }
}
