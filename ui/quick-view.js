import { normalizeOrderNumber } from './order-number.js';

const labels = { status:'حالة الخوادم', 'privacy-security':'جمع البيانات والخصوصية', 'terms-warranty':'الشروط والضمان', support:'الدعم الفني' };
const fromAnime = new URLSearchParams(location.search).get('from') === 'anime' && !!document.querySelector('.info-main');
if (fromAnime) labels['terms-warranty'] = 'قوانين كرانشي رول';
let dialog;
let previewRequest;
function closeDrawer() { dialog?.close(); }
function ensureDrawer() {
  if (dialog) return dialog;
  dialog = document.createElement('dialog');
  dialog.className = 'quick-view-drawer';
  dialog.setAttribute('dir', 'rtl');
  dialog.setAttribute('aria-labelledby', 'quickViewTitle');
  dialog.innerHTML = '<div class="drawer-head"><strong data-drawer-title></strong><button type="button" data-drawer-close aria-label="إغلاق">✕</button></div><div data-drawer-content></div><a data-drawer-full>فتح الصفحة الرسمية الكاملة ←</a>';
  dialog.querySelector('[data-drawer-title]').id = 'quickViewTitle';
  document.body.appendChild(dialog);
  dialog.querySelector('[data-drawer-close]').addEventListener('click', closeDrawer);
  dialog.addEventListener('close', () => { if (!dialog.open) previewRequest?.abort(); });
  dialog.addEventListener('click', event => { if (event.target === dialog) closeDrawer(); });
  return dialog;
}
document.addEventListener('click', async event => {
  const link = event.target.closest?.('[data-quick-view]');
  if (!link || event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  if (!['advpro.app','localhost','127.0.0.1'].includes(location.hostname)) return;
  const name = link.dataset.quickView;
  if (!Object.hasOwn(labels, name)) return;
  event.preventDefault();
  previewRequest?.abort();
  const request = new AbortController();
  previewRequest = request;
  const drawer = ensureDrawer();
  const body = drawer.querySelector('[data-drawer-content]');
  drawer.querySelector('[data-drawer-title]').textContent = labels[name];
  body.textContent = 'جارٍ تحميل المحتوى…';
  body.scrollTop = 0;
  drawer.querySelector('[data-drawer-full]').href = '/' + name + (fromAnime ? '?from=anime' : '');
  drawer.showModal();
  try {
    const response = await fetch('/' + name, { cache:'no-store', signal:request.signal });
    if (!response.ok) throw new Error('unavailable');
    const page = new DOMParser().parseFromString(await response.text(), 'text/html');
    const content = page.querySelector('main.info-main');
    if (!content) throw new Error('missing-content');
    const preview = content.querySelector('.info-content') || content;
    if (request.signal.aborted || !drawer.open) return;
    const field = preview.querySelector('[data-support-order]');
    if (field) {
      field.id = 'drawerSupportOrder';
      preview.querySelector('label[for="supportOrder"]').htmlFor = field.id;
    }
    for (const section of preview.querySelectorAll('section[id]')) section.removeAttribute('id');
    body.replaceChildren(...[...preview.children].map(node => document.importNode(node, true)));
    if (name === 'status') updateHealth();
    if (name === 'support') initSupport(body);
  } catch {
    if (!request.signal.aborted) body.textContent = 'تعذر تحميل المحتوى. افتح الصفحة الكاملة للمحاولة مجددًا.';
  }
});
let latestHealthCheck;
async function updateHealth() {
  const outputs = [...document.querySelectorAll('[data-health-result]')];
  const badges = [...document.querySelectorAll('[data-portal-health]')];
  if (!outputs.length && !badges.length) return;
  const check = new AbortController();
  latestHealthCheck?.abort();
  latestHealthCheck = check;
  const refreshButtons = [...document.querySelectorAll('[data-health-refresh]')];
  for (const button of refreshButtons) { button.disabled = true; (button.querySelector('span') || button).textContent = 'جارٍ تحديث الفحص…'; }
  try {
    const response = await fetch('/api/health', { cache:'no-store', signal:check.signal });
    const data = await response.json();
    if (check.signal.aborted) return;
    const healthy = response.ok && data.status === 'ok';
    for (const output of outputs) { output.textContent = healthy ? 'بوابة الاستعلام وقاعدة الطلبات تعملان' : 'اتصال قاعدة الطلبات غير متاح مؤقتًا'; output.closest('.status-overview')?.setAttribute('data-status', healthy ? 'operational' : 'degraded'); }
    const checked = new Date(data.checkedAt || Date.now());
    for (const stamp of document.querySelectorAll('[data-health-checked]')) stamp.textContent = new Intl.DateTimeFormat('ar-SA',{dateStyle:'medium',timeStyle:'short'}).format(Number.isNaN(checked.getTime()) ? new Date() : checked);
    for (const component of document.querySelectorAll('[data-component="portal"],[data-component="database"]')) component.textContent = healthy ? 'تعمل' : 'متعثرة مؤقتًا';
    for (const badge of badges) { badge.dataset.status = healthy ? 'operational' : 'degraded'; badge.querySelector('.health-copy').textContent = healthy ? 'حالة الخدمة: تعمل بكفاءة' : 'اتصال قاعدة الطلبات غير متاح مؤقتًا'; }
  } catch {
    if (check.signal.aborted) return;
    for (const output of outputs) {
      output.textContent = 'تعذر الاتصال بفحص الحالة. حاول مجددًا بعد قليل.';
      output.closest('.status-overview')?.setAttribute('data-status','degraded');
    }
    for (const component of document.querySelectorAll('[data-component="portal"],[data-component="database"]')) component.textContent = 'تعذّر الفحص';
    for (const badge of badges) { badge.dataset.status = 'degraded'; badge.querySelector('.health-copy').textContent = 'تعذر الاتصال بفحص الحالة'; }
  }
  finally {
    if (!check.signal.aborted) {
      for (const button of refreshButtons) { button.disabled = false; (button.querySelector('span') || button).textContent = 'تحديث الفحص الآن'; }
    }
  }
}
function initSupport(root) {
  const field = root.querySelector('[data-support-order]');
  const link = root.querySelector('[data-support-whatsapp]');
  if (!field || !link) return;
  const destination = new URL(link.href);
  function updateLink() {
    const number = normalizeOrderNumber(field.value);
    const portal = fromAnime ? 'كرانشي رول' : 'أدفانسد برو';
    const message = 'مرحبًا، أحتاج مساعدة بشأن الطلب' + (number ? ' #' + number : '') + ' في بوابة ' + portal + '.';
    destination.searchParams.set('text', message);
    link.href = destination.href;
  }
  field.addEventListener('input', updateLink);
  updateLink();
  fetch('/api/public/system-settings').then(response => response.ok ? response.json() : null).then(settings => {
    if (!/^\d{7,15}$/.test(settings?.supportWhatsapp || '')) return;
    destination.pathname = '/' + settings.supportWhatsapp;
    link.textContent = 'التواصل عبر واتساب ←';
    updateLink();
  }).catch(() => { /* Keep the support number embedded in the page. */ });
}
document.addEventListener('click', event => { if (event.target.closest?.('[data-health-refresh]')) updateHealth(); });
function initInfoPage() {
  if (fromAnime) {
    const title = labels['terms-warranty'];
    if (location.pathname === '/terms-warranty') {
      document.querySelector('.info-intro h1').textContent = title;
      document.title = title + ' | أدفانسد برو';
    }
    for (const link of document.querySelectorAll('a[href="/"], a[href="https://advpro.app/"]')) {
      link.href = 'https://anime.advpro.app/';
    }
    for (const link of document.querySelectorAll('a[href^="/"], a[href^="https://advpro.app/"]')) {
      const url = new URL(link.href, location.href);
      if (url.origin === location.origin && labels[url.pathname.slice(1)]) {
        url.searchParams.set('from', 'anime');
        link.href = url.href;
        if (url.pathname === '/terms-warranty') (link.querySelector('span') || link).textContent = title;
      }
    }
    const back = document.querySelector('.info-back');
    if (back) back.textContent = '→ العودة إلى بوابة كرانشي رول';
  }
  for (const field of document.querySelectorAll('[data-support-order]')) field.value = new URLSearchParams(location.search).get('order') || '';
  initSupport(document);
  updateHealth();
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initInfoPage, { once:true });
else initInfoPage();
