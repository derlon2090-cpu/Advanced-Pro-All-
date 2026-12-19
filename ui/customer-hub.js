import { normalizeLoyaltyOrder, normalizeLoyaltyPhone } from './loyalty-login-input.js';

const sessionKey = 'advpro_client_hub_session';
const referralKey = 'advpro_referral';
const incomingUrl = new URL(location.href);
const incomingReferral = (incomingUrl.searchParams.get('ref') || '').toUpperCase();
let referralCode = /^[A-Z0-9]{8,32}$/.test(incomingReferral) ? incomingReferral : null;
try {
  if (referralCode) localStorage.setItem(referralKey, referralCode);
  else referralCode = localStorage.getItem(referralKey);
} catch {}
let claimingReferral = false;
const $ = id => document.getElementById(id);
const formatNumber = new Intl.NumberFormat('ar-SA-u-nu-latn').format;
const formatDate = new Intl.DateTimeFormat('ar-SA', { dateStyle: 'medium', calendar: 'gregory', timeZone: 'Asia/Riyadh' });
const eligibilityNames = {
  eligible: 'مؤهل للتعويض الفوري ✓',
  review_required: 'تعويض بمراجعة سريعة',
  ineligible: 'غير مؤهل للتعويض الفوري',
};
let session;
try { session = localStorage.getItem(sessionKey); } catch {}
let pendingRequest;
let redeeming = false;
let refreshRequestId = 0;

// Only share a verified balance with the storefront window that opened this hub.
const storefront = 'https://advanced-pro.com';
const openerWindow = location.origin === 'https://my.advpro.app' && location.hash === '#salla-points' && window.opener;
let storefrontId, balanceRevision = 0;
async function shareBalance(verified) {
  const revision = ++balanceRevision;
  if (!openerWindow || !storefrontId) return;
  let points = null;
  if (verified) {
    try {
      const result = await api('hub', { storefrontCustomerId: storefrontId });
      if (Number.isSafeInteger(result.points)) points = result.points;
    } catch {}
  }
  if (revision === balanceRevision) {
    openerWindow.postMessage({ type: 'advpro-balance', id: storefrontId, points }, storefront);
  }
}
if (openerWindow) {
  window.addEventListener('message', event => {
    if (event.origin !== storefront || event.source !== openerWindow || storefrontId) return;
    if (event.data?.type !== 'advpro-account' || !/^[1-9]\d{0,19}$/.test(event.data.id)) return;
    storefrontId = String(event.data.id);
    void shareBalance(session === 'cookie');
  });
  openerWindow.postMessage({ type: 'advpro-ready' }, storefront);
}

function setSession(value) {
  session = value;
  void shareBalance(value === 'cookie');
  try {
    // The server now owns the HttpOnly session cookie. Remove legacy browser tokens
    // after the first successful authenticated request.
    localStorage.removeItem(sessionKey);
  } catch {}
}

function normalizeLoginPhone(value) {
  const digits = String(value || '').replace(/[٠-٩]/g, digit => String(digit.charCodeAt(0) - 1632))
    .replace(/[۰-۹]/g, digit => String(digit.charCodeAt(0) - 1776)).replace(/\D/g, '');
  return /^(00966|966|0)?5\d{8}$/.test(digits) ? '966' + digits.slice(-9) : '';
}

function normalizeLoginOrder(value) {
  const digits = String(value || '').replace(/[٠-٩]/g, digit => String(digit.charCodeAt(0) - 1632))
    .replace(/[۰-۹]/g, digit => String(digit.charCodeAt(0) - 1776)).replace(/[\s#＃]/g, '');
  return /^\d{1,30}$/.test(digits) ? digits : '';
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

async function api(route, values) {
  const freshLogin = route === 'hub' && values && ('phone' in values || 'order_number' in values);
  const requestSession = session;
  const response = await fetch('/api/public/customer/' + route, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', ...(!freshLogin && session && session !== 'cookie' && { authorization: 'Bearer ' + session }) },
    body: JSON.stringify(values || {}),
  });
  const data = await response.json();
  if (!response.ok) {
    if (route !== 'hub' && response.status === 401 && requestSession && session === requestSession) clearAccount();
    throw Object.assign(new Error(data.message || 'تعذر تنفيذ الطلب.'), { code: data.code });
  }
  return data;
}

function clearAccount() {
  setSession(null);
  pendingRequest = null;
  $('new-coupon').close();
  $('new-coupon-body').replaceChildren();
  for (const id of ['greeting', 'balance', 'eligibility', 'eligibility-reason', 'next-reward', 'tiers', 'review-orders', 'orders', 'ledger', 'coupons']) {
    $(id)?.replaceChildren();
  }
  $('account').hidden = true;
  $('referral-card').hidden = true;
  $('referral-actions').replaceChildren();
  delete $('loyalty-hero').dataset.level;
  $('logout').hidden = true;
  $('login').hidden = false;
}

function action(text, url) {
  const link = element('a', text, 'action quiet');
  link.href = url;
  return link;
}

function renderCoupon(row, storeUrl, latest = false) {
  const card = element('article', undefined, latest ? '' : 'card compact');
  const code = element('p', row.coupon_code, 'code');
  code.dir = 'ltr';
  const copy = element('button', 'نسخ الكود ⧉', 'quiet');
  copy.onclick = async () => {
    try { await navigator.clipboard.writeText(row.coupon_code); copy.textContent = 'تم النسخ ✓'; }
    catch { copy.textContent = 'حدّد الكود وانسخه'; }
  };
  const date = formatDate.format(new Date(row.expiry_date + 'T00:00:00+03:00'));
  const expired = Date.parse(row.expiry_date + 'T00:00:00+03:00') <= Date.now();
  const actions = element('div', undefined, 'row');
  actions.append(copy, action('استخدام الكود في المتجر ←', storeUrl));
  card.append(element('h3', (latest ? 'تم إصدار كود خصم بقيمة ' : 'خصم ') + formatNumber(row.amount) + ' ريال'), code,
    element('p', (expired ? 'انتهت الصلاحية في ' : 'صالح حتى ') + date), actions);
  return card;
}

function progress(value, max, label) {
  const bar = element('progress');
  bar.setAttribute('aria-label', label);
  bar.max = max;
  bar.value = Math.min(max, Math.max(0, value));
  return bar;
}

function renderTier(tier, data) {
  const card = element('article', undefined, 'card compact');
  card.id = 'reward-' + tier.id;
  const remaining = Math.max(0, tier.points - data.total_points);
  const button = element('button', 'استبدال بـ ' + formatNumber(tier.points) + ' نقطة ←');
  button.disabled = remaining > 0 || Boolean(data.pending) || redeeming;
  button.onclick = () => redeem(tier.id);
  card.append(element('h3', 'خصم ' + formatNumber(tier.amount) + ' ريال', 'gold'),
    progress(data.total_points, tier.points, 'التقدم نحو خصم ' + tier.amount + ' ريال'),
    element('p', remaining ? 'متبقي ' + formatNumber(remaining) + ' نقطة' : 'المكافأة متاحة'), button);
  return card;
}

async function redeem(tierId, requestId) {
  if (redeeming) return;
  const actingSession = session;
  redeeming = true;
  $('tiers').querySelectorAll('button').forEach(button => { button.disabled = true; });
  pendingRequest = { tierId, id: requestId || (pendingRequest?.tierId === tierId ? pendingRequest.id : crypto.randomUUID()) };
  $('notice').textContent = 'جارٍ إصدار كود الخصم…';
  try {
    const { coupon } = await api('redeem-points', { tier_id: tierId, request_id: pendingRequest.id });
    if (actingSession !== session) return;
    pendingRequest = null;
    $('new-coupon-body').replaceChildren(renderCoupon(coupon, $('account').dataset.store, true));
    $('new-coupon').showModal();
    $('notice').textContent = 'تم إصدار كود الخصم.';
  } catch (error) {
    if (error.code === 'FAILED') pendingRequest = null;
    $('notice').textContent = error.message;
  } finally {
    redeeming = false;
    if (session && actingSession === session) {
      try { await refresh(); }
      catch { $('notice').textContent += ' حدّث الصفحة لإعادة تحميل الرصيد.'; }
    }
  }
}

function reviewCard(order, bonus) {
  const card = element('article', undefined, 'card compact');
  const stars = element('div', undefined, 'stars');
  stars.setAttribute('role', 'group');
  stars.setAttribute('aria-label', 'اختر نجمة لإرسال تقييمك');
  const comment = element('textarea');
  comment.setAttribute('aria-label', 'ملاحظة اختيارية قبل التقييم');
  comment.placeholder = 'ملاحظة قصيرة قبل التقييم (اختياري)';
  comment.maxLength = 1000;
  const status = element('p', '', 'status');
  status.setAttribute('role', 'status');
  for (let i = 1; i <= 5; i++) {
    const star = element('button', '★');
    star.type = 'button';
    star.setAttribute('aria-label', 'إرسال تقييم ' + i + ' من 5');
    star.onclick = async () => {
      const previousSession = session;
      [...stars.children].forEach((button, index) => {
        button.disabled = true;
        button.dataset.lit = index < i;
      });
      status.textContent = 'جارٍ تسجيل التقييم…';
      try {
        await api('rate-order', { order_id: order.id, rating: i, comment: comment.value });
      } catch (error) {
        status.textContent = error.message;
        [...stars.children].forEach(button => { button.disabled = false; });
        return;
      }
      if (previousSession !== session) return;
      status.textContent = 'تم تسجيل تقييمك ✓';
      card.classList.add('review-celebration');
      document.querySelector('.balance').classList.add('review-celebration');
      $('notice').textContent = 'تم تسجيل تقييمك ✓';
      await new Promise(resolve => setTimeout(resolve, matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 650));
      if (previousSession !== session) return;
      document.querySelector('.balance').classList.remove('review-celebration');
      try { await refresh(); }
      catch { $('notice').textContent = 'تم حفظ تقييمك. حدّث الصفحة لعرض الرصيد.'; }
    };
    stars.append(star);
  }
  card.append(element('h3', '#' + order.order_number + ' · ' + (order.product_name || 'اشتراك')),
    ...(bonus && order.earned_points > 0 ? [element('p', '✦ اربح +' + formatNumber(bonus) + ' نقطة عند التقييم', 'gold')] : []),
    comment, stars, status);
  return card;
}

function renderReferral(referral) {
  const label = $('referral-progress-label');
  const bar = $('referral-progress');
  const description = $('referral-description');
  const actions = $('referral-actions');
  $('referral-card').hidden = false;
  label.textContent = formatNumber(referral.completed) + ' / ' + formatNumber(referral.goal) + ' أصدقاء أكملوا طلبًا مدفوعًا';
  bar.max = referral.goal;
  bar.value = Math.min(referral.completed, referral.goal);
  $('referral-stars')?.querySelectorAll('span').forEach((star, index) => {
    star.classList.toggle('is-complete', index < Math.min(referral.completed, referral.goal));
    star.setAttribute('aria-label', index < referral.completed ? 'دعوة مكتملة' : 'دعوة متبقية');
  });
  description.textContent = !referral.url ? 'يتوفر رابط الدعوة مع اشتراك سارٍ.' : referral.bonus_points ?
    'تكسب ' + formatNumber(referral.bonus_points) + ' نقطة عند أول طلب مدفوع لكل صديق.' : '';
  actions.replaceChildren();
  if (!referral.url) return;
  const code = element('bdi', referral.code, 'code');
  const copy = element('button', 'نسخ رابط الدعوة ⧉', 'quiet');
  copy.type = 'button';
  copy.onclick = async () => {
    try { await navigator.clipboard.writeText(referral.url); copy.textContent = 'تم نسخ الرابط ✓'; }
    catch { copy.textContent = 'افتح الرابط لنسخه'; }
  };
  actions.append(code, copy, action('فتح رابط الدعوة ↗', referral.url));
}

function renderOrder(order, reward, balance) {
  const card = element('article', undefined, 'card compact');
  const cancelled = ['refunded','cancelled','canceled'].includes(order.payment_status) || order.status === 'cancelled';
  const suspended = ['suspended','suspended_security'].includes(order.status);
  const expired = order.status === 'expired' || order.expires_at && Date.parse(order.expires_at) <= Date.now();
  const label = cancelled ? 'ملغى أو مسترجع' : suspended ? 'معلّق' : order.active ?
    'متبقي ' + formatNumber(order.days_remaining) + ' يوم' : expired ? 'منتهي' : 'قيد التجهيز';
  card.append(element('h3', order.product_name || 'اشتراك'), element('p', 'طلب #' + order.order_number + ' · ' + label),
    element('p', '✦ ' + formatNumber(order.earned_points) + ' نقطة مكتسبة', 'gold'));
  if (order.portal_url) card.append(action('عرض بيانات الدخول ←', order.portal_url));
  else if (!cancelled && expired) card.append(action('تجديد الآن ←', order.renewal_url));
  const millisecondsLeft = Date.parse(order.expires_at) - Date.now();
  if (order.active && millisecondsLeft > 0 && millisecondsLeft <= 72 * 3600000 && reward) {
    const prompt = element('div', undefined, 'renewal-prompt');
    prompt.append(element('p', 'اشتراكك ينتهي قريبًا. لديك ' + formatNumber(balance) +
      ' نقطة تكفي لخصم ' + formatNumber(reward.amount) + ' ريال على التجديد.'), action('عرض مكافأة التجديد ←', '#reward-' + reward.id));
    card.append(prompt);
  }
  return card;
}

async function confirmReferral() {
  if (!/^[A-Z0-9]{8,32}$/.test(referralCode || '') || claimingReferral) return;
  const previousSession = session;
  claimingReferral = true;
  try {
    const result = await api('claim-referral', { referral_code: referralCode });
    if (previousSession !== session || result.pending) return;
    referralCode = null;
    try { localStorage.removeItem(referralKey); } catch {}
    if (incomingUrl.searchParams.has('ref')) {
      incomingUrl.searchParams.delete('ref');
      history.replaceState(null, '', incomingUrl);
    }
    if (result.rewarded) $('notice').textContent = 'تم تأكيد الدعوة لهذا الطلب ✓';
  } catch {
    // Keep the code for the next verified visit if the claim could not complete.
  } finally { claimingReferral = false; }
}

async function refresh(values) {
  const requestId = ++refreshRequestId;
  const previous = session;
  const data = await api('hub', values);
  if (requestId !== refreshRequestId || previous !== session) return;
  setSession('cookie');
  void confirmReferral();
  $('login').hidden = true;
  $('logout').hidden = false;
  $('account').hidden = false;
  $('account').dataset.store = data.store_url;
  $('greeting').textContent = 'أهلًا، ' + data.customer_name;
  const { level, completed } = data.membership;
  $('membership-level').textContent = { silver: 'عضو فضي', gold: 'عضو ذهبي', platinum: 'عضو بلاتيني' }[level];
  $('membership-card').dataset.level = level;
  $('loyalty-hero').dataset.level = level;
  $('membership-info').textContent = formatNumber(completed) + ' طلب مكتمل · ' + '5 نقاط لكل قطعة' +
    (level === 'platinum' ? ' · أولوية في التعويض عند الأهلية' : '');
  renderReferral(data.referral);
  $('eligibility').textContent = eligibilityNames[data.eligibility.status];
  $('eligibility').className = 'badge ' + data.eligibility.status;
  $('eligibility-reason').textContent = data.eligibility.reason;
  $('balance').textContent = formatNumber(data.total_points) + ' نقطة';
  const next = data.tiers.find(tier => tier.points > data.total_points) || data.tiers.at(-1);
  $('next-progress').max = next.points;
  $('next-progress').value = Math.max(0, Math.min(next.points, data.total_points));
  $('reward-ring-arc').setAttribute('stroke-dasharray', ($('next-progress').value / next.points * 100) + ' 100');
  $('next-reward').textContent = next.points > data.total_points ?
    'متبقي ' + formatNumber(next.points - data.total_points) + ' نقطة للوصول إلى خصم ' + formatNumber(next.amount) + ' ريال.' : 'رصيدك يكفي لجميع مستويات الخصم.';
  $('tiers').replaceChildren(...data.tiers.map(tier => renderTier(tier, data)));
  if (data.pending) {
    const retry = element('button', 'متابعة إصدار كود الخصم', 'quiet');
    retry.disabled = redeeming;
    retry.onclick = () => redeem(data.pending.tier_id, data.pending.id);
    $('tiers').append(retry);
  }
  const reviews = data.orders.filter(order => order.can_review);
  $('ratings').hidden = !reviews.length;
  $('review-orders').replaceChildren(...reviews.map(order => reviewCard(order, data.review_bonus_points)));
  const renewalReward = [...data.tiers].reverse().find(tier => tier.points <= data.total_points);
  $('orders').replaceChildren(...data.orders.map(order => renderOrder(order, renewalReward, data.total_points)));
  $('coupons').replaceChildren(...(data.coupons.length ? data.coupons.map(row => renderCoupon(row, data.store_url)) : [element('p', 'لا توجد أكواد مستبدلة بعد.')]));
  $('ledger').replaceChildren(...(data.ledger.length ? data.ledger.map(row => {
    const item = element('li', undefined, 'row');
    const description = element('div', row.reason_ar);
    const date = element('time', formatDate.format(new Date(row.created_at)));
    date.dateTime = row.created_at;
    description.append(date);
    const amount = element('strong', (row.points_delta > 0 ? '+' : '') + formatNumber(row.points_delta), row.points_delta > 0 ? 'credit' : 'debit');
    amount.dir = 'ltr';
    item.append(description, amount);
    return item;
  }) : [element('li', 'لا توجد حركات نقاط بعد.')]));
}

$('logout').onclick = async () => {
  try {
    const response = await fetch('/api/public/customer/hub', { method: 'POST', credentials: 'same-origin',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ logout: true }) });
    if (!response.ok) throw new Error();
    clearAccount();
    $('notice').textContent = 'تم تسجيل الخروج.';
  } catch { $('notice').textContent = 'تعذر تسجيل الخروج الآن. حاول مجددًا.'; }
};
const loginForm = $('login-form');
const loginFeedback = $('login-feedback');
const loginPhone = loginForm.elements.phone;
const loginOrder = loginForm.elements.order_number;

function showLoginFeedback(message = '', state = 'error', field) {
  for (const input of [loginPhone, loginOrder]) {
    const hint = input === loginPhone ? 'login-phone-hint' : '';
    input.removeAttribute('aria-invalid');
    const description = [hint, input === field ? loginFeedback.id : ''].filter(Boolean).join(' ');
    if (description) input.setAttribute('aria-describedby', description);
    else input.removeAttribute('aria-describedby');
  }
  loginFeedback.dataset.state = state;
  loginFeedback.textContent = message;
  if (field) {
    field.setAttribute('aria-invalid', 'true');
    field.focus();
  }
}

loginForm.addEventListener('input', () => {
  if (loginFeedback.dataset.state === 'error') showLoginFeedback();
});

loginForm.onsubmit = async event => {
  event.preventDefault();
  const button = loginForm.querySelector('button[type="submit"]');
  if (button.disabled) return;
  const phone = normalizeLoyaltyPhone(loginPhone.value);
  const order_number = normalizeLoyaltyOrder(loginOrder.value);
  if (!phone) {
    showLoginFeedback('أدخل رقم الجوال السعودي الكامل المسجّل في الطلب.', 'error', loginPhone);
    return;
  }
  if (!order_number) {
    showLoginFeedback('أدخل رقم الطلب بالأرقام. يمكنك كتابة علامة # معه.', 'error', loginOrder);
    return;
  }
  button.disabled = true;
  showLoginFeedback('جارٍ التحقق من بيانات الدخول…', 'pending');
  try {
    await refresh({ phone, order_number });
    loginForm.reset();
    showLoginFeedback();
  }
  catch (error) { showLoginFeedback(error.message); }
  finally { button.disabled = false; }
};
if (session) {
  $('login').hidden = true;
  refresh().catch(() => { if (refreshRequestId === 1) clearAccount(); });
}
else refresh().catch(() => {});
