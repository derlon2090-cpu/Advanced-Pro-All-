import { bindingHeaders } from './device-bind-client.js';

const tones = {
  vault_unlocked: ['orange', '▣'], approval_window_opened: ['blue', '◷'],
  approval_link_opened: ['blue', '↗'], login_approved: ['green', '✓'],
  geo_vpn_blocked: ['red', '!'], device_reset: ['blue', '↻'],
  device_registered: ['blue', '➜'], password_rotated: ['violet', '✦'],
};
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
  let events = [], stopped = false, busy = false, lastUpdated = null;
  const byOrder = /^[a-f0-9-]{36}$/i.test(orderId);
  const base = byOrder ? '/api/public/orders/' + encodeURIComponent(orderId) + '/session-logs'
    : '/api/public/track/' + encodeURIComponent(token) + '/session-logs';
  const listUrl = byOrder ? base + '?token=' + encodeURIComponent(token) : base;
  container.classList.add('session-log-card');
  container.replaceChildren();
  const header = node('div', 'session-log-head');
  const heading = node('div', 'session-log-heading');
  heading.append(node('span', 'session-log-heading-icon', '◷'));
  const titles = node('div');
  const title = node('h2', '', 'سجل الجلسة');
  const subtitle = node('p', '', 'آخر 3 أحداث حقيقية للدخول والموافقة مرتبطة بهذا الطلب.');
  titles.append(title, subtitle); heading.append(titles);
  const badge = node('button', 'session-log-live', 'جارٍ التحديث…'); badge.type = 'button';
  header.append(heading, badge);
  const list = node('ol', 'session-log-list'); list.setAttribute('aria-live', 'polite');
  container.append(header, list);
  if (Array.isArray(initialEvents)) {
    events = initialEvents.slice(0, 3);
    lastUpdated = Date.now();
    badge.textContent = '● تحديث حي';
  }
  function render() {
    list.replaceChildren();
    if (!events.length) {
      list.append(node('li', 'session-log-empty', 'لا توجد أحداث مسجلة بعد — ستظهر هنا تلقائيًا أحدث عمليات الدخول والموافقة.'));
    }
    for (const event of events.slice(0, 3)) {
      const item = node('li', 'session-log-event');
      item.dataset.tone = tones[event.type]?.[0] || 'blue';
      const icon = node('span', 'session-log-icon', tones[event.type]?.[1] || '◷');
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
      lastUpdated = Date.now(); badge.textContent = '● تحديث حي';
      render();
    } catch { badge.dataset.error = 'true'; badge.textContent = 'إعادة المحاولة';
      if (!lastUpdated) list.replaceChildren();
      subtitle.textContent = 'تعذّر جلب السجل مؤقتًا' + (ref ? ' (ref ' + ref + ')' : ''); }
    finally { busy = false; badge.disabled = false; }
  };
  const onRefresh = () => { void refresh(); };
  window.addEventListener('session-log-refresh', onRefresh);
  document.addEventListener('visibilitychange', onRefresh);
  const timer = setInterval(onRefresh, 30000);
  badge.onclick = onRefresh;
  if (Array.isArray(initialEvents)) render(); else void refresh();
  return () => { stopped = true; clearInterval(timer); window.removeEventListener('session-log-refresh', onRefresh); document.removeEventListener('visibilitychange', onRefresh); };
}
