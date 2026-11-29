const cooldownMessage = 'تم تعليق عرض البيانات مؤقتًا لمدة 12 ساعة بسبب تكرار مخالفة شروط الدخول عبر التطبيق الرسمي والجهاز الموثّق.';

export const activeCooldown = order => Boolean(order?.cooldown_until && new Date(order.cooldown_until) > new Date());

export function sendCooldown(response, order) {
  const seconds = Math.max(1, Math.ceil((new Date(order.cooldown_until) - Date.now()) / 1000));
  return response.status(403).setHeader('Retry-After', String(seconds)).setHeader('Cache-Control', 'private, no-store').json({
    code: 'SECURITY_COOLDOWN',
    message: cooldownMessage,
    cooldownUntil: order.cooldown_until,
  });
}

export async function registerSecurityStrike(db, order, reason, metadata = {}) {
  if (!order?.id) return { security_strikes: Number(order?.security_strikes || 0), cooldown_until: order?.cooldown_until || null, recorded: false };
  const result = await db('rpc/record_order_security_strike', {
    method: 'POST',
    body: JSON.stringify({ p_order_id: order.id, p_reason: String(reason || 'SECURITY_VIOLATION').slice(0, 80), p_metadata: metadata }),
  });
  if (!result.ok) return { security_strikes: Number(order.security_strikes || 0), cooldown_until: order.cooldown_until || null, recorded: false };
  return (await result.json())[0] || { security_strikes: 0, cooldown_until: null, recorded: false };
}

export async function strikeAndRespond({ db, response, order, reason, metadata, fallback }) {
  const state = await registerSecurityStrike(db, order, reason, metadata).catch(() => ({}));
  if (state.cooldown_until && new Date(state.cooldown_until) > new Date()) return sendCooldown(response, { ...order, cooldown_until: state.cooldown_until });
  return fallback();
}
