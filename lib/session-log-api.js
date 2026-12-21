import { parseDetailedDeviceInfo } from './device-info.js';
import { trustedClientIp } from './shared-rate-limit.js';
import { crunchyrollNetwork } from './crunchyroll-network.js';

const actions = {
  otp_code_updated: ['login_approved', 'تحديث كود الدخول داخل النافذة نفسها'],
  otp_resend_mismatch: ['geo_vpn_blocked', 'رفض كود بديل لاختلاف بيانات الجلسة'],
  approved: ['login_approved', 'مطابقة جهاز المشاهدة لكود الدخول'],
  allowed_with_note: ['login_approved', 'مطابقة جهاز المشاهدة مع اختلاف المدينة'],
  login_confirmed: ['login_approved', 'تأكيد نجاح الدخول (Crunchyroll)'],
  blocked: ['geo_vpn_blocked', 'حجب الكود لعدم تطابق الجهاز أو الدولة'],
  otp_confirmation_mismatch: ['geo_vpn_blocked', 'رفض تأكيد الدخول لعدم تطابق بيانات الجلسة'],
  device_mismatch_otp: ['geo_vpn_blocked', 'حجب الكود لاختلاف الجهاز المعتمد'],
  browser_login_attempt: ['geo_vpn_blocked', 'حجب الكود لمحاولة دخول من متصفح'],
  crunchyroll_vault_consent: ['vault_unlocked', 'فتح خزنة بيانات الحساب'],
  customer_credential_reveal: ['vault_unlocked', 'فتح خزنة بيانات الحساب'],
  crunchyroll_approval_consumed: ['approval_window_opened', 'فتح نافذة مراقبة الموافقة'],
  crunchyroll_approval_window_reopened: ['approval_window_opened', 'إعادة فتح نافذة الموافقة'],
  crunchyroll_approval_link_opened: ['approval_link_opened', 'فتح رابط الموافقة الرسمي'],
  crunchyroll_approval_geo_blocked: ['geo_vpn_blocked', 'حجب رسالة دخول من دولة مختلفة'],
  crunchyroll_network_blocked: ['geo_vpn_blocked', 'حجب محاولة من اتصال غير معتمد'],
  strict_browser_device_reset: ['device_reset', 'إعادة توثيق الجهاز'],
  crunchyroll_tv_self_reset: ['device_reset', 'تصفير شاشة المشاهدة'],
  order_password_rotated: ['password_rotated', 'تحديث كلمة مرور الحساب'],
  troubleshooter_account_replaced: ['account_replaced', 'نقل تلقائي إلى حساب بديل'],
  crunchyroll_login_confirmed_by_mail: ['login_approved', 'تأكيد نجاح الدخول (Crunchyroll)'],
};
const decisions = {
  registered_strict_browser: ['device_registered', 'تسجيل أول جهاز موثّق'],
  customer_device_reset: ['device_reset', 'نقل توثيق الجهاز'],
};
const safe = value => String(value || '').replace(/[<>\r\n]/g, '').slice(0, 140) || null;
const count = (response, rows) => {
  const match = String(response.headers?.get?.('content-range') || '').match(/\/(\d+)$/);
  return match ? Number(match[1]) : rows.length;
};
export function maskSessionIp(value) {
  const ip = String(value || '').trim();
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) return ip.split('.').slice(0, 2).join('.') + '.**.**';
  if (ip.includes(':')) return ip.split(':').filter(Boolean).slice(0, 3).join(':') + ':…';
  return null;
}
export function requestSessionDetails(request) {
  const headers = request.headers || {};
  const parsed = parseDetailedDeviceInfo(String(headers['user-agent'] || ''));
  let city = String(headers['x-vercel-ip-city'] || '').slice(0, 100);
  try { city = decodeURIComponent(city); } catch {}
  city = safe(city);
  const country = safe(crunchyrollNetwork(request).country);
  return {
    device_label: safe([parsed.os || parsed.deviceType, parsed.browser].filter(Boolean).join(' • ')),
    location_label: [city, country].filter(Boolean).join('، ') || null,
    ip_masked: maskSessionIp(trustedClientIp(request)),
  };
}
export async function recordOrderSessionEvent(db, request, order, action, metadata = {}) {
  if (!Object.hasOwn(actions, action)) throw new Error('Unsupported session event');
  return db('audit_logs', { method: 'POST', body: JSON.stringify({
    store_id: order.store_id || null, actor_type: 'system', action,
    entity_type: 'order', entity_id: order.id,
    metadata: { ...requestSessionDetails(request), ...metadata },
  }) });
}
const eventId = (source, id) => `${source}:${id}`;
const shortRef = (source, id) => source === 'audit'
  ? 'EV-A' + Number(id).toString(16).toUpperCase().padStart(7, '0')
  : 'EV-D' + String(id).replace(/-/g, '').slice(0, 7).toUpperCase();
const projectAudit = row => ({
  id: eventId('audit', row.id), ref: shortRef('audit', row.id),
  type: actions[row.action][0], title: actions[row.action][1], createdAt: row.created_at,
  device: safe(row.metadata?.device_label), location: safe(row.metadata?.location_label),
  ipMasked: maskSessionIp(row.metadata?.ip_masked) || safe(row.metadata?.ip_masked),
});
const projectDevice = row => ({
  id: eventId('device', row.id), ref: shortRef('device', row.id),
  type: decisions[row.decision][0], title: decisions[row.decision][1], createdAt: row.occurred_at,
  device: safe(row.device_name), location: [safe(row.city_name), safe(row.country_code)].filter(Boolean).join('، ') || null,
  ipMasked: maskSessionIp(row.ip_address),
});
async function loadEvents(db, orderId) {
  const auditQuery = new URLSearchParams({ select: 'id,action,metadata,created_at', entity_type: 'eq.order',
    entity_id: 'eq.' + orderId, action: 'in.(' + Object.keys(actions).join(',') + ')', order: 'created_at.desc', limit: '10' });
  const deviceQuery = new URLSearchParams({ select: 'id,decision,device_name,city_name,country_code,ip_address,occurred_at',
    order_id: 'eq.' + orderId, decision: 'in.(' + Object.keys(decisions).join(',') + ')', order: 'occurred_at.desc', limit: '10' });
  const flagsQuery = new URLSearchParams({ select: 'metadata', entity_type: 'eq.order', entity_id: 'eq.' + orderId,
    action: 'eq.customer_session_event_flagged', order: 'created_at.desc', limit: '100' });
  const [audit, device, flags] = await Promise.all([
    db('audit_logs?' + auditQuery, { headers: { Prefer: 'count=exact' } }),
    db('device_access_events?' + deviceQuery, { headers: { Prefer: 'count=exact' } }),
    db('audit_logs?' + flagsQuery),
  ]);
  if (!audit.ok || !device.ok || !flags.ok) throw new Error('Session logs unavailable');
  const [auditRows, deviceRows, flagRows] = await Promise.all([audit.json(), device.json(), flags.json()]);
  const flagged = new Set(flagRows.map(row => row.metadata?.event_id));
  const events = [...auditRows.filter(row => actions[row.action]).map(projectAudit),
    ...deviceRows.filter(row => decisions[row.decision]).map(projectDevice)]
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, 10)
    .map(event => ({ ...event, flagged: flagged.has(event.id) }));
  return { events, totalCount: count(audit, auditRows) + count(device, deviceRows) };
}
export async function handleOrderSessionLogs(request, response, db, order) {
  response.setHeader('Cache-Control', 'private, no-store');
  if (request.method === 'GET') {
    try {
      const result = await loadEvents(db, order.id);
      return response.status(200).json(result);
    } catch { return response.status(503).json({ message: 'تعذر تحميل سجل الجلسة.' }); }
  }
  if (request.method !== 'POST' || request.query?._route !== 'session-log-flag') return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
  let id = String(request.body?.eventId || request.query?.logId || '');
  try { id = decodeURIComponent(id); } catch {}
  if (!/^(?:audit:[0-9]{1,19}|device:[a-f0-9-]{36})$/i.test(id)) return response.status(400).json({ message: 'مرجع الحدث غير صالح.' });
  try {
    const { events } = await loadEvents(db, order.id);
    const event = events.find(item => item.id === id);
    if (!event) return response.status(404).json({ message: 'لم يُعثر على الحدث في سجل هذا الطلب.' });
    if (!event.flagged) {
      const stored = await db('audit_logs', { method: 'POST', body: JSON.stringify({
        store_id: order.store_id || null, actor_type: 'customer', action: 'customer_session_event_flagged',
        entity_type: 'order', entity_id: order.id, metadata: { event_id: id, short_ref: event.ref },
      }) });
      if (!stored.ok) throw new Error('Audit write failed');
    }
    const notification = await db('admin_notifications?on_conflict=dedupe_key', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates' }, body: JSON.stringify({
      dedupe_key: 'session-flag:' + order.id + ':' + id, category: 'security', severity: 'warning',
      title: 'بلاغ عن نشاط غير معروف', message: 'أبلغ العميل عن حدث في سجل الجلسة: #' + event.ref,
      source: 'customer-session-log', entity_type: 'order', entity_id: order.id,
      action_tab: 'security', action_ref_id: order.id, is_read: false,
    }) });
    if (!notification.ok) throw new Error('Notification write failed');
    return response.status(200).json({ flagged: true });
  } catch { return response.status(503).json({ message: 'تعذر إرسال البلاغ. حاول مجددًا.' }); }
}
