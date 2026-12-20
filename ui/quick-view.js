const labels = { status:'حالة الخوادم', 'privacy-security':'جمع البيانات والخصوصية', 'terms-warranty':'الشروط والضمان', support:'الدعم الفني' };
const returnPortals = { anime:'https://anime.advpro.app/' };
let dialog;
function closeDrawer() { dialog?.close(); }
function ensureDrawer() {
  if (dialog) return dialog;
  dialog = document.createElement('dialog');
  dialog.className = 'quick-view-drawer';
  dialog.setAttribute('dir', 'rtl');
  dialog.setAttribute('aria-label', 'معاينة سريعة');
  dialog.innerHTML = '<div class="drawer-head"><strong data-drawer-title></strong><button type="button" data-drawer-close aria-label="إغلاق">✕</button></div><div data-drawer-content></div><a data-drawer-full>فتح الصفحة الرسمية الكاملة ←</a>';
  document.body.appendChild(dialog);
  dialog.querySelector('[data-drawer-close]').addEventListener('click', closeDrawer);
  dialog.addEventListener('click', event => { if (event.target === dialog) closeDrawer(); });
  return dialog;
}
document.addEventListener('click', async event => {
  const link = event.target.closest?.('[data-quick-view]');
  if (!link) return;
  if (!['advpro.app','localhost','127.0.0.1'].includes(location.hostname)) return;
  event.preventDefault();
  const name = link.dataset.quickView;
  if (!labels[name]) return;
  const drawer = ensureDrawer();
  drawer.querySelector('[data-drawer-title]').textContent = labels[name];
  drawer.querySelector('[data-drawer-content]').textContent = 'جارٍ تحميل المحتوى…';
  drawer.querySelector('[data-drawer-full]').href = '/' + name;
  drawer.showModal();
  try {
    const response = await fetch('/' + name, { cache:'no-store' });
    if (!response.ok) throw new Error('unavailable');
    const page = new DOMParser().parseFromString(await response.text(), 'text/html');
    const content = page.querySelector('main.info-main');
    if (!content) throw new Error('missing-content');
    const preview = content.querySelector('.info-content') || content;
    drawer.querySelector('[data-drawer-content]').replaceChildren(...[...preview.children].map(node => document.importNode(node, true)));
    updateHealth();
    updateSupport();
  } catch { drawer.querySelector('[data-drawer-content]').textContent = 'تعذر تحميل المحتوى. افتح الصفحة الكاملة للمحاولة مجددًا.'; }
});
async function updateHealth() {
  const outputs = [...document.querySelectorAll('[data-health-result]')];
  const badges = [...document.querySelectorAll('[data-portal-health]')];
  if (!outputs.length && !badges.length) return;
  const refreshButtons = [...document.querySelectorAll('[data-health-refresh]')];
  for (const button of refreshButtons) { button.disabled = true; (button.querySelector('span') || button).textContent = 'جارٍ تحديث الفحص…'; }
  try {
    const response = await fetch('/api/health', { cache:'no-store' });
    const data = await response.json();
    const healthy = response.ok && data.status === 'ok';
    for (const output of outputs) { output.textContent = healthy ? 'بوابة الاستعلام وقاعدة الطلبات تعملان' : 'اتصال قاعدة الطلبات غير متاح مؤقتًا'; output.closest('.status-overview')?.setAttribute('data-status', healthy ? 'operational' : 'degraded'); }
    const checked = new Date(data.checkedAt || Date.now());
    for (const stamp of document.querySelectorAll('[data-health-checked]')) stamp.textContent = new Intl.DateTimeFormat('ar-SA',{dateStyle:'medium',timeStyle:'short'}).format(Number.isNaN(checked.getTime()) ? new Date() : checked);
    for (const component of document.querySelectorAll('[data-component="portal"],[data-component="database"]')) component.textContent = healthy ? 'تعمل' : 'متعثرة مؤقتًا';
    for (const badge of badges) { badge.dataset.status = healthy ? 'operational' : 'degraded'; badge.querySelector('.health-copy').textContent = healthy ? 'حالة الخدمة: تعمل بكفاءة' : 'اتصال قاعدة الطلبات غير متاح مؤقتًا'; }
  } catch { for (const output of outputs) { output.textContent = 'تعذر الاتصال بفحص الحالة. حاول مجددًا بعد قليل.'; output.closest('.status-overview')?.setAttribute('data-status','degraded'); } for (const badge of badges) { badge.dataset.status = 'degraded'; badge.querySelector('.health-copy').textContent = 'تعذر الاتصال بفحص الحالة'; } }
  finally { for (const button of refreshButtons) { button.disabled = false; (button.querySelector('span') || button).textContent = 'تحديث الفحص الآن'; } }
}
function updateSupport() {
  for (const field of document.querySelectorAll('[data-support-order]')) {
    const link = field.closest('section')?.querySelector('[data-support-whatsapp]');
    if (!link) continue;
    const number = String(field.value || '').replace(/[^0-9]/g,'').slice(0,30);
    link.href = 'https://wa.me/?text=' + encodeURIComponent('مرحبًا، أحتاج مساعدة بشأن الطلب' + (number ? ' #' + number : '') + ' في بوابة أدفانسد برو.');
  }
}
document.addEventListener('input', event => { if (event.target.matches?.('[data-support-order]')) updateSupport(); });
document.addEventListener('click', event => { if (event.target.closest?.('[data-health-refresh]')) updateHealth(); });
function initInfoPage() {
  const source = new URLSearchParams(location.search).get('from');
  const returnUrl = returnPortals[source];
  if (document.querySelector('.info-main') && returnUrl) {
    for (const link of document.querySelectorAll('a[href="/"], a[href="https://advpro.app/"]')) {
      link.href = returnUrl;
    }
    for (const link of document.querySelectorAll('a[href^="/"], a[href^="https://advpro.app/"]')) {
      const url = new URL(link.href, location.href);
      if (url.origin === location.origin && labels[url.pathname.slice(1)]) {
        url.searchParams.set('from', source);
        link.href = url.href;
      }
    }
    const back = document.querySelector('.info-back');
    if (back) back.textContent = '→ العودة إلى بوابة كرانشي رول';
  }
  for (const field of document.querySelectorAll('[data-support-order]')) field.value = new URLSearchParams(location.search).get('order') || '';
  updateSupport();
  updateHealth();
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initInfoPage, { once:true });
else initInfoPage();
