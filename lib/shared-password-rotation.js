import { randomBytes } from 'node:crypto';
import { encryptPassword } from './account-credentials.js';
import { isSubscriptionExpired } from './subscription-expiry.js';
import { htmlEscape, sendOperationalEmail } from './operational-email.js';
import { servicePortalUrl } from './service-portal.js';

export async function handleSharedPasswordRotation({ request, response, db, action }) {
  response.setHeader('Cache-Control', 'private, no-store');
  return response.status(403).json({ message: 'سياسة الحسابات المشتركة: موافقة واحدة فقط، ولا يسمح بتغيير كلمة المرور أو البريد.' });
  /* Legacy implementation is intentionally unreachable: shared credentials are immutable. */
  const id = String(request.body?.emailAccountId || '');
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
    return response.status(400).json({ message: 'معرّف الحساب غير صالح.' });
  }
  const accountFilter = 'id=eq.' + id + '&account_mode=eq.shared&is_active=eq.true&archived_at=is.null';
  const result = await db('email_accounts?select=service_type,credential_scope,password_updated_at,encrypted_connection&' + accountFilter + '&limit=1');
  if (!result.ok) return response.status(502).json({ message: 'تعذر تحميل الحساب.' });
  const [account] = await result.json();
  if (!account || !['crunchyroll', 'chatgpt'].includes(account.service_type)) {
    return response.status(404).json({ message: 'الحساب المشترك غير متاح للتحديث.' });
  }
  if (['google_identity', 'service_account'].includes(account.credential_scope)) {
    return response.status(403).json({ message: 'هذا الحساب يستخدم هوية تسجيل دخول يديرها مزوّد خارجي.' });
  }
  if (action === 'generate_shared_rotation_password') {
    return response.status(200).json({ password: 'Ap9!' + randomBytes(18).toString('base64url'), version: account.password_updated_at });
  }

  const { newPassword, version, providerUpdated } = request.body;
  if (providerUpdated !== true || !/^Ap9![A-Za-z0-9_-]{24}$/.test(String(newPassword || ''))) {
    return response.status(400).json({ message: 'ولّد كلمة مرور وأكّد تغييرها لدى مزوّد الخدمة أولًا.' });
  }
  if (version !== account.password_updated_at) {
    return response.status(409).json({ message: 'تغيّرت بيانات الحساب أثناء التحديث. تحقّق من كلمة المرور الحالية لدى مزوّد الخدمة.' });
  }

  const members = await db('account_assignments?select=orders(order_number,status,expires_at,customer_email,reminder_email,tracking_token)&released_at=is.null&email_account_id=eq.' + id);
  if (!members.ok) return response.status(502).json({ message: 'تعذر تحميل المشتركين النشطين.' });
  const rows = await members.json();
  const oldVersion = version ? 'eq.' + encodeURIComponent(version) : 'is.null';
  const updatedAt = new Date().toISOString();
  const saved = await db('email_accounts?' + accountFilter + '&password_updated_at=' + oldVersion, {
    method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify({
      encrypted_connection: { ...account.encrypted_connection, password: encryptPassword(newPassword) },
      password_updated_at: updatedAt,
    }),
  });
  if (!saved.ok) return response.status(502).json({ message: 'تعذر حفظ كلمة المرور المشفّرة.' });
  if (!(await saved.json()).length) return response.status(409).json({ message: 'تغيّر الحساب أثناء التحديث.' });

  const notifications = rows.flatMap(({ orders: order }) => {
    if (!order || !['active', 'delivered'].includes(order.status) || isSubscriptionExpired(order)) return [];
    const to = order.reminder_email || order.customer_email;
    if (!to || !order.tracking_token) return [];
    const portal = servicePortalUrl(account.service_type, order.tracking_token);
    return [sendOperationalEmail({
      to, subject: 'تم تحديث بيانات دخول اشتراكك — الطلب #' + order.order_number,
      html: '<div dir="rtl"><p>تم تحديث بيانات دخول اشتراكك.</p><a href="' + htmlEscape(portal) + '">عرض البيانات المحدثة في البوابة</a></div>',
      text: 'تم تحديث بيانات دخول اشتراكك. افتح البوابة: ' + portal,
    })];
  });
  const deliveries = await Promise.allSettled(notifications);
  return response.status(200).json({
    ok: true,
    notified: deliveries.filter(item => item.status === 'fulfilled').length,
    failed: deliveries.filter(item => item.status === 'rejected').length,
  });
}
