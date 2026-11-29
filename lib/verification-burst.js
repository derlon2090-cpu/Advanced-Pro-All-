export async function allowVerification({ db, response, order, account, deliveryId = null, countRepeat = true }) {
  if (account?.account_mode !== 'shared') return true;
  const result = await db('rpc/check_order_verification_burst', {
    method: 'POST',
    body: JSON.stringify({ p_order_id: order.id, p_delivery_id: deliveryId, p_count_repeat: countRepeat }),
  }).catch(() => null);
  const retryAfter = result?.ok ? await result.json().catch(() => null) : null;
  if (!Number.isInteger(retryAfter) || retryAfter < 0) {
    response.status(503).setHeader('Cache-Control', 'private, no-store').json({ message: 'تعذر التحقق من حد الطلبات مؤقتًا. حاول مجددًا بعد قليل.' });
    return false;
  }
  if (retryAfter === 0) return true;
  response.status(429).setHeader('Cache-Control', 'private, no-store').setHeader('Retry-After', String(retryAfter)).json({
    code: 'RATE_BURST_COOLDOWN',
    message: 'تم رصد طلبات تحقق متكررة خلال فترة قصيرة. لضمان استقرار الحساب المشترك، يرجى المحاولة بعد 30 دقيقة والدخول من التطبيق الرسمي على جهازك الموثّق فقط.',
  });
  return false;
}
