import { encryptPassword } from './account-credentials.js';
import { inspectBinding } from './device-binding.js';

const cleanToken = value => /^[a-zA-Z0-9_-]{16,128}$/.test(String(value || '')) ? String(value) : null;

export async function updatePrivatePassword(request, response, db) {
  if (request.method !== 'POST') return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
  const token = cleanToken(request.body?.token);
  const password = String(request.body?.newPassword || request.body?.password || '');
  const confirmation = String(request.body?.confirmation ?? password);
  if (!token) return response.status(400).json({ message: 'رابط الطلب غير صالح.' });
  if (password !== confirmation) return response.status(400).json({ message: 'تأكيد كلمة المرور غير مطابق.' });
  if (password.length < 10 || password.length > 128 || !/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
    return response.status(400).json({ message: 'استخدم 10 أحرف على الأقل تتضمن حروفًا وأرقامًا.' });
  }
  const params = new URLSearchParams({
    select: 'id,status,service_type,expires_at,locked_device_name,device_bind_token_hash,account_assignments(email_account_id,released_at,email_accounts(id,account_mode,service_type,credential_scope,encrypted_connection))',
    tracking_token: 'eq.' + token,
    limit: '1',
  });
  const found = await db('orders?' + params);
  const [order] = found.ok ? await found.json() : [];
  if (!found.ok) return response.status(502).json({ message: 'تعذر تحميل الحساب.' });
  if (!order) return response.status(404).json({ message: 'الطلب غير موجود.' });
  if (!['active','delivered'].includes(String(order.status || '').toLowerCase())) return response.status(403).json({ message: 'يجب أن يكون الاشتراك ساريًا لتغيير كلمة المرور.' });
  if (order.service_type !== 'crunchyroll') return response.status(403).json({ code:'CRUNCHYROLL_PRIVATE_REQUIRED', message:'تغيير كلمة المرور متاح لحساب Crunchyroll الخاص فقط، ولا يشمل Google أو ChatGPT أو حسابات الخدمات الأخرى.' });
  if (order.expires_at && new Date(order.expires_at) <= new Date()) return response.status(410).json({ message: 'انتهت صلاحية الاشتراك.' });
  const binding = inspectBinding(request, order);
  if (!binding.ok) return response.status(403).json({ code: binding.code || 'DEVICE_MISMATCH', message: 'يجب تنفيذ التغيير من الجهاز الموثّق.' });
  const assignment = order.account_assignments?.find(item => !item.released_at);
  const account = Array.isArray(assignment?.email_accounts) ? assignment.email_accounts[0] : assignment?.email_accounts;
  if (!account || account.account_mode !== 'private' || account.service_type !== 'crunchyroll' || account.credential_scope !== 'crunchyroll_native') {
    return response.status(403).json({ code: 'PRIVATE_ACCOUNT_REQUIRED', message: 'تغيير كلمة المرور الذاتي متاح للحسابات الخاصة فقط.' });
  }
  const updatedAt = new Date().toISOString();
  const encryptedConnection = { ...(account.encrypted_connection || {}), password: encryptPassword(password) };
  const saved = await db('email_accounts?id=eq.' + encodeURIComponent(account.id) + '&account_mode=eq.private&service_type=eq.crunchyroll&credential_scope=eq.crunchyroll_native', {
    method: 'PATCH',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify({
      encrypted_connection: encryptedConnection,
      password_updated_at: updatedAt,
      customer_updated_password_at: updatedAt,
    }),
  });
  if (!saved.ok || !(await saved.json()).length) return response.status(502).json({ message: 'تعذر تحديث كلمة المرور.' });
  await db('audit_logs', {
    method: 'POST',
    body: JSON.stringify({
      actor_type: 'customer',
      action: 'private_account_password_updated',
      entity_type: 'order',
      entity_id: order.id,
      metadata: { email_account_id: account.id },
    }),
  }).catch(() => null);
  return response.status(200).setHeader('Cache-Control', 'private, no-store').json({ ok: true, updatedAt });
}
