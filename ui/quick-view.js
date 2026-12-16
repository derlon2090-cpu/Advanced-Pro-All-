const labels = { status:'حالة الخوادم', 'privacy-security':'جمع البيانات والخصوصية', 'terms-warranty':'الشروط والضمان', support:'الدعم الفني' };
let dialog;
function closeDrawer() { dialog?.close(); }
function ensureDrawer() {
  if (dialog) return dialog;
  dialog = document.createElement('dialog');
  dialog.className = 'quick-view-drawer';
  dialog.innerHTML = '<div class="drawer-head"><strong data-drawer-title></strong><button type="button" data-drawer-close aria-label="إغلاق">✕</button></div><div data-drawer-content></div><a data-drawer-full>فتح الصفحة الكاملة ↗</a>';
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
    drawer.querySelector('[data-drawer-content]').replaceChildren(...[...content.children].map(node => document.importNode(node, true)));
    updateHealth();
    updateSupport();
  } catch { drawer.querySelector('[data-drawer-content]').textContent = 'تعذر تحميل المحتوى. افتح الصفحة الكاملة للمحاولة مجددًا.'; }
});
async function updateHealth() {
  const outputs = [...document.querySelectorAll('[data-health-result]')];
  const badges = [...document.querySelectorAll('[data-portal-health]')];
  if (!outputs.length && !badges.length) return;
  try {
    const response = await fetch('/api/health', { cache:'no-store' });
    const data = await response.json();
    for (const output of outputs) { output.textContent = response.ok && data.status === 'operational' ? '● خدمة التحقق وقاعدة البيانات تستجيبان الآن' : 'تعذر تأكيد حالة الخدمة حاليًا. حاول مجددًا بعد قليل.'; output.dataset.status = data.status; }
    for (const badge of badges) { badge.dataset.status = data.status; badge.querySelector('.health-copy').textContent = response.ok && data.status === 'operational' ? 'جميع الخوادم ورادار الرموز يعملان بكفاءة' : 'تعذر تأكيد حالة الخدمة حاليًا'; }
  } catch { for (const output of outputs) output.textContent = 'تعذر تأكيد حالة الخدمة حاليًا. حاول مجددًا بعد قليل.'; for (const badge of badges) { badge.dataset.status = 'degraded'; badge.querySelector('.health-copy').textContent = 'تعذر تأكيد حالة الخدمة حاليًا'; } }
}
function updateSupport() {
  const field = document.querySelector('[data-support-order]');
  const link = document.querySelector('[data-support-whatsapp]');
  if (!field || !link) return;
  const number = String(field.value || '').replace(/[^0-9]/g,'').slice(0,30);
  link.href = 'https://wa.me/?text=' + encodeURIComponent('مرحبًا، أحتاج مساعدة بشأن الطلب' + (number ? ' #' + number : '') + ' في بوابة أدفانسد برو.');
}
document.addEventListener('input', event => { if (event.target.matches?.('[data-support-order]')) updateSupport(); });
const supportField = document.querySelector('[data-support-order]');
if (supportField) supportField.value = new URLSearchParams(location.search).get('order') || '';
updateSupport();
updateHealth();
