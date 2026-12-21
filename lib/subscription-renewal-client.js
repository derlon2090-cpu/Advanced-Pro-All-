const fallbackStore = 'https://salla.sa';

export function renewalUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:') return url.href;
  } catch {}
  return fallbackStore;
}

export const isAdministrativeOrderBlock = data => ['ORDER_CANCELLED', 'ORDER_SUSPENDED'].includes(data?.code);

export function expiryError(data, fallback) {
  return Object.assign(new Error(data.message || fallback), { data });
}

export function mountRenewalCard(container, data) {
  if (data?.code !== 'SUBSCRIPTION_EXPIRED' || !container) return false;
  let card = container.querySelector('.subscription-renewal');
  if (!card) {
    card = document.createElement('section');
    card.className = 'subscription-renewal';
    card.dir = 'rtl';
    card.tabIndex = -1;
    card.innerHTML = `<style>
      .subscription-renewal{box-sizing:border-box;margin:18px auto;padding:clamp(16px,5vw,28px);width:100%;max-width:580px;max-height:100dvh;overflow:auto;border:1px solid #ea580c66;border-radius:20px;background:#0e1220eb;backdrop-filter:blur(16px);color:#f8fafc;text-align:right;box-shadow:0 18px 42px #0005}
      .subscription-renewal h2{display:inline-block;padding:7px 12px;margin:0 0 8px;border-radius:20px;background:#7c2d124d;color:#fed7aa;font-size:1rem}
      .subscription-renewal dl{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:14px 0}.subscription-renewal dt{font-weight:700}.subscription-renewal dd{margin:3px 0;color:#cbd5e1}
      .subscription-renewal p{line-height:1.8;color:#e2e8f0}.subscription-renewal .renewal-action{display:block;padding:12px;text-align:center;background:#c2410c;color:#fff;border-radius:12px;text-decoration:none;font-weight:800}
      .subscription-renewal button{width:100%;margin-top:10px;padding:9px;border:1px solid #fed7aa55;border-radius:10px;background:transparent;color:#fed7aa;font:inherit;cursor:pointer}.subscription-renewal button[hidden]{display:none}
    </style><h2></h2><dl><div><dt>تاريخ التفعيل</dt><dd></dd></div><div><dt>تاريخ الانتهاء</dt><dd></dd></div></dl>
    <p>انتهت صلاحية هذا الاشتراك وتم إخفاء بيانات الدخول تلقائيًا. جدّد اشتراكك الآن للحصول على تفعيل فوري جديد.</p>
    <a class="renewal-action">تجديد الاشتراك الآن ←</a>
    <button type="button" hidden>مشاركة رابط الدعوة للحصول على كود خصم ⧉</button><small role="status"></small>`;
    container.append(card);
  }
  const date = value => value && Number.isFinite(Date.parse(value))
    ? new Intl.DateTimeFormat('ar-SA-u-ca-gregory', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Riyadh' }).format(new Date(value))
    : 'غير متوفر';
  const title = card.querySelector('h2'), link = card.querySelector('.renewal-action');
  if (title) title.textContent = (data.status === 'refunded' ? 'تم استرداد الطلب • #' : 'انتهت مدة الاشتراك • طلب #') + String(data.order_number || '').replace(/^#/, '');
  const elapsed = (data.server_now ? Date.parse(data.server_now) : Date.now()) - Date.parse(data.expires_at);
  if (title && data.status !== 'refunded' && Number.isFinite(elapsed) && elapsed >= 0) {
    const days = Math.floor(elapsed / 86400000);
    title.textContent = days === 0 ? 'انتهى اشتراكك منذ أقل من يوم' :
      days === 1 ? 'انتهى اشتراكك منذ يوم' : days === 2 ? 'انتهى اشتراكك منذ يومين' :
      'انتهى اشتراكك منذ ' + days + (days <= 10 ? ' أيام' : ' يومًا');
  }
  if (card.querySelector('dl')) card.querySelector('dl').hidden = Boolean(data.archived);
  const [activated, expired] = card.querySelectorAll('dd');
  if (activated) activated.textContent = date(data.activated_at);
  if (expired) expired.textContent = date(data.expires_at);
  if (link) link.href = renewalUrl(data.renewal_url);
  const explanation = card.querySelector('p');
  if (explanation) explanation.textContent = data.status === 'refunded' ? 'تم استرداد قيمة الطلب وأُوقف الوصول إلى الخدمة. يمكنك الاشتراك مجددًا من المتجر.' : data.explanation?.message || 'انتهت صلاحية هذا الاشتراك وتم إخفاء بيانات الدخول تلقائيًا. جدّد الباقة من المتجر.';
  if (link) link.textContent = data.status === 'refunded' ? 'إعادة الاشتراك' : 'تجديد الاشتراك الآن ←';
  const share = card.querySelector('button'), status = card.querySelector('small');
  if (status) status.textContent = '';
  share?.toggleAttribute('hidden', !data.referral_code);
  if (share && status) share.onclick = async () => {
    try {
      await navigator.clipboard.writeText('https://advpro.app/?ref=' + encodeURIComponent(data.referral_code));
      status.textContent = 'تم نسخ رابط الدعوة ✓';
    } catch {
      status.textContent = 'تعذر نسخ رابط الدعوة.';
    }
  };
  card.focus();
  return true;
}

export function watchSubscriptionExpiry(order, onExpire) {
  const expiresAt = Date.parse(order.expires_at);
  if (!Number.isFinite(expiresAt)) return () => {};
  let timer;
  const stop = () => {
    clearTimeout(timer);
    window.removeEventListener('pageshow', check);
    document.removeEventListener('visibilitychange', check);
  };
  function check() {
    clearTimeout(timer);
    const remaining = expiresAt - Date.now();
    if (remaining > 0) {
      timer = setTimeout(check, Math.min(remaining, 2147483647));
      return;
    }
    stop();
    onExpire({
      code: 'SUBSCRIPTION_EXPIRED', order_number: order.order_number, activated_at: order.starts_at,
      expires_at: order.expires_at, renewal_url: order.renewal_url,
    });
  }
  window.addEventListener('pageshow', check);
  document.addEventListener('visibilitychange', check);
  timer = setTimeout(check, Math.max(0, Math.min(expiresAt - Date.now(), 2147483647)));
  return stop;
}
