import { authenticatedAdmin } from './admin-auth.js';
import { guardAdminRequest, isCrossOriginAdminRequest } from './admin-security.js';
import { isAdminHost, requestHost } from './host-routing.js';

export async function adminOrderPreview(request, response, db, filters) {
  if (!isAdminHost(requestHost(request))) return false;
  if (isCrossOriginAdminRequest(request)) {
    response.status(403).json({ message: 'طلب غير مسموح.' });
    return true;
  }
  const identity = await guardAdminRequest(request, response);
  if (!identity) return true;
  if (!authenticatedAdmin(request, identity)) {
    response.status(401).json({ message: 'جلسة الإدارة غير صالحة.' });
    return true;
  }
  const params = new URLSearchParams({
    select: 'order_number,product_name,service_type,status,starts_at,expires_at,locked_device_name,free_resets_remaining',
    ...filters, limit: '1',
  });
  const result = await db('orders?' + params);
  const [order] = result.ok ? await result.json() : [];
  if (!result.ok) response.status(502).json({ message: 'تعذر تحميل معاينة الطلب.' });
  else if (!order) response.status(404).json({ message: 'لم يتم العثور على الطلب.' });
  else response.status(200).json({ preview: true, order });
  return true;
}
