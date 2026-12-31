import { bindingHeaders } from './device-bind-client.js';

const eventIcons = {
  vault_unlocked: ['orange', 'M4 10h16v11H4z M8 10V7a4 4 0 0 1 8 0 M12 14v3'],
  approval_window_opened: ['blue', 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M12 7v5l3 2'],
  approval_link_opened: ['blue', 'M14 4h6v6 M20 4l-9 9 M10 5H5a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1h13a1 1 0 0 0 1-1v-5'],
  login_approved: ['green', 'M12 2 4 5v6q0 7 8 11 8-4 8-11V5z M8.5 12l2.5 2.5 5-5'],
  geo_vpn_blocked: ['red', 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M5.6 5.6l12.8 12.8'],
  device_reset: ['blue', 'M3 10a9 9 0 1 1 2 8 M3 4v6h6 M12 8v5l3 2'],
  device_registered: ['blue', 'M21 13V5H3v12h8 M9 21h3 M10 17v4 M15 18l2 2 5-5'],
  password_rotated: ['violet', 'M14 12a6 6 0 1 1-3-3l6-6h4v4h-3v3h-3z M7 16h.1'],
  account_replaced: ['violet', 'M11 7a3 3 0 1 1-6 0 3 3 0 1 1 6 0 M2 20v-2a5 5 0 0 1 5-5h2q2 0 3 1 M14 8h8l-3-3 M22 17h-8l3 3'],
};
const activityIcon = ['blue', 'M2 12h5l3-8 4 16 3-8h5'];
const localTime = value => {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return 'وقت غير متاح';
  const today = new Date();
  const day = date.toDateString() === today.toDateString() ? 'اليوم' :
    date.toLocaleDateString('ar-SA', { day: 'numeric', month: 'short' });
  const elapsed = Math.max(0, Math.floor((Date.now() - date.getTime()) / 60000));
  const relative = elapsed < 1 ? 'الآن' : elapsed < 60 ? `منذ ${elapsed} دقيقة` :
    elapsed < 1440 ? `منذ ${Math.floor(elapsed / 60)} ساعة` : '';
  return `${day}، ${date.toLocaleTimeString('ar-SA', { hour: '2-digit', minute: '2-digit' })}${relative ? ` (${relative})` : ''}`;
};
const node = (tag, className, content) => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (content != null) element.textContent = content;
  return element;
};

export function mountSessionLog(container, token, orderId = '', initialEvents = null) {
  if (!container || !token) return () => {};
  // Crunchyroll emits session-log-refresh on delivery, rejection and confirmation.
  const eventRefresh = container.hasAttribute('data-event-refresh');
  const refreshLabel = eventRefresh ? 'تحديث السجل' : '● تحديث حي';
  let events = [], stopped = false, busy = false, lastUpdated = null;
  const byOrder = /^[a-f0-9-]{36}$/i.test(orderId);
  const base = byOrder ? '/api/public/orders/' + encodeURIComponent(orderId) + '/session-logs'
    : '/api/public/track/' + encodeURIComponent(token) + '/session-logs';
  const listUrl = byOrder ? base + '?token=' + encodeURIComponent(token) : base;
  container.classList.add('session-log-card');
  container.replaceChildren();
  const header = node('div', 'session-log-head');
  const heading = node('div', 'session-log-heading');
  const title = node('h2', '', 'سجل الجلسة');
  const subtitle = node('p', '', 'آخر 3 أحداث حقيقية للدخول والموافقة مرتبطة بهذا الطلب.');
  heading.append(title, subtitle);
  const badge = node('button', 'session-log-live', 'جارٍ التحديث…'); badge.type = 'button';
  header.append(heading, badge);
  const list = node('ol', 'session-log-list'); list.setAttribute('aria-live', 'polite');
  container.append(header, list);
  if (Array.isArray(initialEvents)) {
    events = initialEvents.slice(0, 3);
    lastUpdated = Date.now();
    badge.textContent = refreshLabel;
  }
  function render() {
    list.replaceChildren();
    if (!events.length) {
      list.append(node('li', 'session-log-empty', 'لا توجد أحداث مسجلة بعد — ستظهر هنا تلقائيًا أحدث عمليات الدخول والموافقة.'));
    }
    for (const event of events.slice(0, 3)) {
      const item = node('li', 'session-log-event');
      const [tone, path] = Object.hasOwn(eventIcons, event.type) ? eventIcons[event.type] : activityIcon;
      item.dataset.tone = tone;
      const icon = node('span', 'session-log-icon');
      icon.setAttribute('aria-hidden', 'true');
      icon.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="' + path + '"/></svg>';
      const body = node('div', 'session-log-body');
      body.append(node('strong', '', event.title));
      const details = [event.device, [event.location, event.ipMasked].filter(Boolean).join(' • ')].filter(Boolean);
      if (details.length) body.append(node('span', 'session-log-details', details.join('  |  ')));
      const tail = node('div', 'session-log-tail');
      const time = node('time', '', localTime(event.createdAt)); time.dateTime = event.createdAt;
      time.title = new Date(event.createdAt).toLocaleString('ar-SA');
      tail.append(time, node('small', 'session-log-ref', '#' + event.ref));
      const flag = node('button', 'session-log-flag', 'إبلاغ ⚠'); flag.type = 'button';
      flag.setAttribute('aria-label', `الإبلاغ عن نشاط غير معروف: ${event.title}`);
      if (event.flagged) { flag.disabled = true; flag.textContent = 'تم الإبلاغ ✓'; }
      flag.onclick = async () => {
        flag.disabled = true; flag.textContent = 'جارٍ الإبلاغ…';
        try {
          const flagUrl = byOrder ? base + '/' + encodeURIComponent(event.id) + '/flag?token=' + encodeURIComponent(token) : base + '/flag';
          const response = await fetch(flagUrl, { method: 'POST',
            headers: await bindingHeaders(token, { 'content-type': 'application/json' }),
            body: JSON.stringify({ eventId: event.id }) });
          if (!response.ok) throw new Error('تعذر إرسال البلاغ');
          event.flagged = true; flag.textContent = 'تم الإبلاغ ✓';
        } catch { flag.disabled = false; flag.textContent = 'إعادة الإبلاغ ⚠'; }
      };
      tail.append(flag); item.append(icon, body, tail); list.append(item);
    }
  }
  const refresh = async () => {
    if (stopped || busy || document.hidden) return;
    busy = true; badge.disabled = true; let ref;
    try {
      const response = await fetch(listUrl, { headers: await bindingHeaders(token, { accept: 'application/json' }), cache: 'no-store' });
      ref = response.headers?.get?.('x-request-id')?.slice(0,8);
      if (!response.ok) throw new Error('Session log request failed');
      const data = await response.json();
      if (!Array.isArray(data.events)) throw new Error('Invalid log');
      events = data.events.slice(0,3); badge.removeAttribute('data-error');
      subtitle.textContent = 'آخر 3 أحداث حقيقية للدخول والموافقة مرتبطة بهذا الطلب.';
      lastUpdated = Date.now(); badge.textContent = refreshLabel;
      render();
    } catch { badge.dataset.error = 'true'; badge.textContent = 'إعادة المحاولة';
      if (!lastUpdated) list.replaceChildren();
      subtitle.textContent = 'تعذّر جلب السجل مؤقتًا' + (ref ? ' (ref ' + ref + ')' : ''); }
    finally { busy = false; badge.disabled = false; }
  };
  const onRefresh = () => { void refresh(); };
  window.addEventListener('session-log-refresh', onRefresh);
  document.addEventListener('visibilitychange', onRefresh);
  const timer = eventRefresh ? null : setInterval(onRefresh, 30000);
  badge.onclick = onRefresh;
  if (Array.isArray(initialEvents)) render(); else void refresh();
  return () => { stopped = true; clearInterval(timer); window.removeEventListener('session-log-refresh', onRefresh); document.removeEventListener('visibilitychange', onRefresh); };
}
