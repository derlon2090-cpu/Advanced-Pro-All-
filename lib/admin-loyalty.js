import { compensationEligibility, isUuid, loyaltyRpc } from './customer-loyalty.js';
import { loyaltyMappings, syncProductLoyaltyPointsToSalla } from './salla-loyalty-badge.js';

export async function handleAdminLoyalty(request, response, db, admin) {
  const orderId = request.method === 'POST' ? request.body?.orderId : request.query?.orderId;
  if (!isUuid(orderId)) return response.status(400).json({ message: 'الطلب غير صالح.' });
  try {
    if (request.method === 'GET') {
      const order = await db('orders?select=loyalty_phone&id=eq.' + orderId);
      if (!order.ok) throw new Error('Unable to load order');
      const [row] = await order.json();
      if (!row?.loyalty_phone) return response.status(404).json({ message: 'لا يوجد رقم جوال صالح مرتبط بالطلب.' });
      const data = await loyaltyRpc(db, 'hub', { p_phone: row.loyalty_phone });
      return response.status(200).json({ total_points: data.total_points, eligibility: compensationEligibility(data.orders, data.violations) });
    }
    if (request.method === 'POST') {
      const { points, reason } = request.body;
      if (!Number.isInteger(points) || Math.abs(points) > 1000000 || !points || typeof reason !== 'string' || reason.trim().length < 3) {
        return response.status(400).json({ message: 'اختر عدد نقاط صحيحًا واكتب سبب التعديل.' });
      }
      const balance = await loyaltyRpc(db, 'admin_adjust', { p_order_id: orderId, p_points: points, p_reason: reason, p_actor: String(admin.email || admin.sub || 'admin') });
      return balance === null ? response.status(404).json({ message: 'لا يوجد جوال صالح للطلب.' }) : response.status(200).json({ total_points: balance });
    }
  } catch { return response.status(502).json({ message: 'تعذر الوصول إلى رصيد الولاء.' }); }
  return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
}

export async function handleSallaPointsSync(request, response, db) {
  if (request.method !== 'POST') return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
  if (!process.env.SALLA_ACCESS_TOKEN) return response.status(409).json({ message: 'يلزم رمز سلة بصلاحية products.read_write.' });
  const offset = Number(request.body?.offset ?? 0);
  if (!Number.isSafeInteger(offset) || offset < 0) return response.status(400).json({ message: 'دفعة المزامنة غير صالحة.' });
  try {
    const rows = await loyaltyMappings(db), batch = rows.slice(offset, offset + 6);
    const results = await Promise.allSettled(batch.map(row => syncProductLoyaltyPointsToSalla(row.salla_product_id, row.loyalty_points)));
    return response.status(200).json({
      updated: results.filter(result => result.status === 'fulfilled' && result.value).length,
      unchanged: results.filter(result => result.status === 'fulfilled' && !result.value).length,
      failed: batch.filter((_, i) => results[i].status === 'rejected').map(row => row.salla_product_id),
      next: offset + batch.length < rows.length ? offset + batch.length : null,
    });
  } catch { return response.status(502).json({ message: 'تعذر إكمال مزامنة النقاط.' }); }
}
