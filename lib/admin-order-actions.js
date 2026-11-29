const actions = new Set([
  'cancel', 'suspend', 'activate', 'expire', 'extend_days', 'reset_device_lock',
  'reset_stream_screen', 'clear_strikes', 'reassign_account',
]);

const errors = {
  ORDER_NOT_FOUND: [404, 'لم يتم العثور على الطلب.'],
  AMBIGUOUS_ORDER: [409, 'رقم الطلب مسجل في أكثر من متجر. اختر الطلب من الجدول.'],
  ORDER_CANCELLED: [409, 'أُلغي هذا الطلب نهائيًا.'],
  ORDER_UNPAID: [409, 'يجب أن يكون الطلب مدفوعًا.'],
  EXPIRY_REQUIRED: [409, 'مدّد اشتراك الطلب المنتهي قبل متابعة الإجراء.'],
  INVALID_EXPIRY: [400, 'اختر مدة صحيحة أو تاريخ انتهاء مستقبلي.'],
  INVALID_ACCOUNT: [400, 'اختر حسابًا مختلفًا من المخزون.'],
  ACCOUNT_UNAVAILABLE: [409, 'لا يتوفر مقعد مطابق في المخزون. جرّب حسابًا آخر.'],
  WRONG_SERVICE: [400, 'فك قفل شاشة المشاهدة متاح لطلبات Crunchyroll.'],
};

const isUuid = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);

export async function handleAdminOrderAction(request, response, db) {
  if (request.method !== 'POST') return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
  const orderNumber = request.query?.orderNumber;
  const { action, orderId, reason, days, expiresAt, accountId } = request.body || {};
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
  if (action === 'reassign_account' && !isUuid(accountId)) {
    return response.status(400).json({ message: errors.INVALID_ACCOUNT[1] });
  }
  const unavailable = () => response.status(502).json({ message: 'تعذر تنفيذ إجراء الطلب.' });
  try {
    const result = await db('rpc/admin_order_lifecycle_action', {
      method: 'POST',
      body: JSON.stringify({
        p_order_number: orderNumber,
        p_order_id: orderId ?? null,
        p_action: action,
        p_reason: reason?.trim() || null,
        p_days: action === 'extend_days' ? days ?? null : null,
        p_expires_at: action === 'extend_days' && expiresAt != null ? new Date(expiresAt).toISOString() : null,
        p_account_id: action === 'reassign_account' ? accountId : null,
      }),
    });
    if (!result.ok) return unavailable();
    const data = await result.json();
    if (data.code === 'OK') return response.status(200).json({ ok: true, ...data });
    if (!Object.hasOwn(errors, data.code)) return unavailable();
    const [status, message] = errors[data.code];
    return response.status(status).json({ code: data.code, message });
  } catch {
    return unavailable();
  }
}
