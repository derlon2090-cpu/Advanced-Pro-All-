import { htmlEscape, sendOperationalEmail } from './operational-email.js';
import { orderActionSchemas, validateActionBody } from './action-schema.js';

const actions = new Set([
  'cancel', 'suspend', 'activate', 'activate_with_account', 'expire', 'extend_days', 'reset_device_lock',
  'reset_stream_screen', 'grant_approval_window', 'grant_tv_self_reset', 'unlock_crunchyroll_device', 'clear_strikes', 'reassign_account',
]);

const errors = {
  ORDER_NOT_FOUND: [404, 'لم يتم العثور على الطلب.'],
  AMBIGUOUS_ORDER: [409, 'رقم الطلب مسجل في أكثر من متجر. اختر الطلب من الجدول.'],
  ORDER_CANCELLED: [409, 'أُلغي هذا الطلب نهائيًا.'],
  ORDER_UNPAID: [409, 'يجب أن يكون الطلب مدفوعًا.'],
  EXPIRY_REQUIRED: [409, 'مدّد اشتراك الطلب المنتهي قبل متابعة الإجراء.'],
  INVALID_EXPIRY: [400, 'اختر مدة صحيحة أو تاريخ انتهاء مستقبلي.'],
  ACCOUNT_MODE_MISMATCH: [409, 'نوع الحساب لا يطابق باقة الطلب. اختر حسابًا من النوع المطلوب.'],
  INVALID_ACCOUNT: [400, 'اختر حسابًا مناسبًا من المخزون.'],
  ACCOUNT_UNAVAILABLE: [409, 'لا يتوفر مقعد مطابق في المخزون. جرّب حسابًا آخر.'],
  WRONG_SERVICE: [400, 'فك قفل شاشة المشاهدة متاح لطلبات Crunchyroll.'],
  TV_RESET_NOT_USED: [409, 'فرصة تصفير الشاشة ما زالت متاحة لهذا الطلب.'],
  TV_SCREEN_NOT_VERIFIED: [409, 'يلزم توثيق شاشة التلفاز مجددًا قبل منح فرصة تصفير إضافية.'],
  REASON_REQUIRED: [400, 'أدخل سبب منح فرصة التصفير الإضافية.'],
  WINDOW_NOT_ELIGIBLE: [409, 'يتاح التمديد بعد انتهاء نافذة سابقة لم يُفتح فيها رابط الموافقة.'],
  RESET_NOT_READY: [409, 'لم يسبق فتح نافذة لهذا الطلب.'],
  SEAT_UNAVAILABLE: [409, 'المقعد أو الطلب غير متاح لهذا الإجراء.'],
  DEVICE_NOT_LOCKED: [409, 'جهاز المشاهدة غير مقفل لهذا الطلب.'],
};

const isUuid = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const dbDetail = error => typeof error?.message === 'string' ? error.message.replace(/\s+/g, ' ').slice(0, 240) : '';

const lifecycleBody = (orderNumber, orderId, action, reason, accountId = null, days = null, expiresAt = null) => ({
  p_order_number: orderNumber,
  p_order_id: orderId ?? null,
  p_action: action,
  p_reason: reason?.trim() || null,
  p_days: days,
  p_expires_at: expiresAt,
  p_account_id: accountId,
});

async function lifecycle(db, body) {
  const result = await db('rpc/admin_order_lifecycle_action', { method: 'POST', body: JSON.stringify(body) });
  return { ok: result.ok, data: await result.json().catch(() => ({})) };
}
function actionResponse(response, data) {
  if (data.code === 'OK') return response.status(200).json({ ok: true, ...data });
  if (!Object.hasOwn(errors, data.code)) return response.status(502).json({ message: 'تعذر تنفيذ إجراء الطلب.' });
  const [status, message] = errors[data.code];
  return response.status(status).json({ code: data.code, message });
}

export async function handleAdminOrderAction(request, response, db) {
  if (request.method !== 'POST') return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
  const invalidField=validateActionBody(request.body,orderActionSchemas);
  if (invalidField) return response.status(400).json({ code:'INVALID_ACTION_BODY', message:'حقل غير معروف أو بنية غير صالحة: '+invalidField });
  const orderNumber = request.query?.orderNumber;
  const { action, orderId, reason, days, expiresAt, accountId } = request.body || {};
  if (action === 'reset_stream_screen') return response.status(409).json({ code:'STREAM_DEVICE_PERMANENTLY_LOCKED', message:'جهاز المشاهدة المعتمد نهائي. يمكن فتح نافذة إعادة دخول للجهاز نفسه فقط.' });
  if (typeof orderNumber !== 'string' || !orderNumber.trim() || orderNumber.length > 80 ||
      (orderId != null && !isUuid(orderId)) || !actions.has(action) ||
      (reason != null && (typeof reason !== 'string' || reason.length > 1000))) {
    return response.status(400).json({ message: 'بيانات إجراء الطلب غير صالحة.' });
  }
  if (action === 'extend_days' && ((days == null) === (expiresAt == null) ||
      (days != null && (!Number.isInteger(days) || days < 1 || days > 3660)) ||
      (expiresAt != null && (typeof expiresAt !== 'string' || !(Date.parse(expiresAt) > Date.now()))))) {
    return response.status(400).json({ message: errors.INVALID_EXPIRY[1] });
  }
  if (['reassign_account', 'activate_with_account'].includes(action) && !isUuid(accountId)) {
    return response.status(400).json({ message: errors.INVALID_ACCOUNT[1] });
  }
  if (['grant_tv_self_reset','unlock_crunchyroll_device','grant_approval_window'].includes(action) &&
      (!isUuid(orderId) || String(reason || '').trim().length < 5)) {
    return response.status(400).json({ message: 'حدد الطلب واكتب سبب الإجراء الإداري (5 أحرف على الأقل).' });
  }
  const unavailable = () => response.status(502).json({ message: 'تعذر تنفيذ إجراء الطلب.' });
  try {
    if (action === 'grant_approval_window') {
      const result = await db('rpc/crunchyroll_approval_window_v2', { method: 'POST', body: JSON.stringify({
        p_action: 'admin_grant', p_order_id: orderId, p_reason: reason.trim(),
      }) });
      const data = await result.json().catch(() => ({}));
      if (!result.ok && ['PGRST202','42883'].includes(data.code))
        return response.status(503).json({ message: 'طبّق ترحيل نوافذ الموافقة قبل منح تمديد.' });
      return result.ok ? actionResponse(response, data) : unavailable();
    }
    const activating = action === 'activate_with_account';
    let waitingNotification = null;
    if (activating && isUuid(orderId)) {
      const previous = await db(`orders?select=order_number,status,reminder_email&id=eq.${encodeURIComponent(orderId)}&limit=1`).catch(() => null);
      if (previous?.ok) {
        const [row] = await previous.json().catch(() => []);
        if (row?.status === 'awaiting_restock' && row.reminder_email) waitingNotification = row;
      }
    }
    const notifyWaiting = async () => {
      if (!waitingNotification) return;
      const number = String(waitingNotification.order_number || '').replace(/[^0-9]/g,'');
      const url = `https://advpro.app/?order=${encodeURIComponent(number)}`;
      await sendOperationalEmail({to:waitingNotification.reminder_email,
        subject:`تم تجهيز مقعد طلبك #${number}`,
        text:`تم تخصيص مقعد طلبك #${number}. افتح البوابة: ${url}`,
        html:`<div dir="rtl"><h2>اشتراكك جاهز</h2><p>تم تخصيص مقعد طلبك #${htmlEscape(number)}.</p><a href="${htmlEscape(url)}">فتح بوابة الطلب</a></div>`}).catch(() => null);
    };
    const granting = action === 'grant_tv_self_reset';
    const unlocking = action === 'unlock_crunchyroll_device';
    const result = await db(unlocking ? 'rpc/admin_unlock_crunchyroll_device' : granting ? 'rpc/admin_grant_crunchyroll_tv_reset' : activating ? 'rpc/admin_activate_order_with_account' : 'rpc/admin_order_lifecycle_action', {
      method: 'POST',
      body: JSON.stringify(granting || unlocking ? { p_order_id:orderId,p_reason:reason.trim() } : activating ? {
        p_order_number: orderNumber,
        p_order_id: orderId ?? null,
        p_account_id: accountId,
        p_reason: reason?.trim() || null,
      } : lifecycleBody(orderNumber, orderId, action, reason,
        action === 'reassign_account' ? accountId : null,
        action === 'extend_days' ? days ?? null : null,
        action === 'extend_days' && expiresAt != null ? new Date(expiresAt).toISOString() : null)),
    });
    if (!result.ok) {
      const failure = await result.json().catch(() => ({}));
      if (activating && ['PGRST202', '42883'].includes(failure?.code)) {
        // A new RPC may be absent from PostgREST's cache, or a function used
        // inside it may be missing. Try the established lifecycle RPC first.
        const assigned = await lifecycle(db, lifecycleBody(orderNumber, orderId, 'reassign_account', reason, accountId));
        if (!assigned.ok) return response.status(503).json({
          code: assigned.data.code || 'RPC_UNAVAILABLE',
          message: 'تعذر استدعاء إجراء إدارة الطلبات: ' + (dbDetail(assigned.data) || 'تحقق من تطبيق ترحيل دورة الطلبات على قاعدة الموقع.'),
        });
        if (assigned.data.code !== 'OK' && assigned.data.code !== 'INVALID_ACCOUNT') return actionResponse(response, assigned.data);
        const activated = await lifecycle(db, lifecycleBody(orderNumber, orderId, 'activate', reason));
        if (!activated.ok || activated.data.code !== 'OK') {
          return response.status(503).json({ code: 'PARTIAL_ACTIVATION', message: 'تم تحديد الحساب، لكن تعذر تحديث حالة الطلب: ' +
            (dbDetail(activated.data) || activated.data.code || 'أعد فتح الطلب وحاول مجددًا.') });
        }
        await notifyWaiting();
        return response.status(200).json({ ok: true, ...activated.data, account_id: accountId, fallback: true });
      }
      if (failure?.code === 'PGRST202') {
        return response.status(503).json({ code: failure.code, message: 'إجراء قاعدة البيانات غير ظاهر في ذاكرة Supabase. حدّث ذاكرة المخطط ثم أعد المحاولة.' });
      }
      if (failure?.code === '42883') {
        return response.status(503).json({ code: failure.code, message: 'دالة مطلوبة داخل قاعدة البيانات غير موجودة. تحقق من تطبيق الترحيلات على قاعدة الموقع نفسها.' });
      }
      return unavailable();
    }
    const data = await result.json();
    if (activating && data?.code === 'OK') await notifyWaiting();
    return actionResponse(response, data);
  } catch {
    return unavailable();
  }
}
