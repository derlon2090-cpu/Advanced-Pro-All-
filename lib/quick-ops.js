const storageKey = 'advpro-privacy-blur';
const admin = location.hostname === 'waleed.advpro.app' || location.pathname.startsWith('/admin');
try { if (sessionStorage.getItem(storageKey) === 'on') document.documentElement.classList.add('privacy-blur'); } catch {}

const sensitive = /[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+|\b(?:\d{1,3}\.){3}\d{1,3}\b|(?:\+?966|0)5\d{8}\b/g;
function markSensitive(root) {
  if (!root) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent || parent.closest('script,style,textarea,button,.privacy-value,[contenteditable]')) return NodeFilter.FILTER_REJECT;
      sensitive.lastIndex = 0;
      return sensitive.test(node.textContent || '') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const value = node.textContent || '';
    const fragment = document.createDocumentFragment();
    let start = 0;
    for (const match of value.matchAll(sensitive)) {
      if (match.index > start) fragment.append(document.createTextNode(value.slice(start, match.index)));
      const span = document.createElement('span');
      span.className = 'privacy-value';
      span.textContent = match[0];
      fragment.append(span);
      start = match.index + match[0].length;
    }
    if (start) {
      fragment.append(document.createTextNode(value.slice(start)));
      node.replaceWith(fragment);
    }
  }
}

function mountPrivacyButton() {
  if (document.getElementById('apPrivacyToggle')) return;
  const host = admin ? document.querySelector('.ap-actions') : document.querySelector('.top, header');
  if (!host) return;
  const button = document.createElement('button');
  button.id = 'apPrivacyToggle';
  button.type = 'button';
  button.className = 'ap-privacy-toggle';
  button.setAttribute('aria-label', 'تبديل وضع الخصوصية');
  button.textContent = '◉ الخصوصية';
  button.setAttribute('aria-pressed', document.documentElement.classList.contains('privacy-blur') ? 'true' : 'false');
  button.addEventListener('click', () => {
    const on = document.documentElement.classList.toggle('privacy-blur');
    button.setAttribute('aria-pressed', String(on));
    try { sessionStorage.setItem(storageKey, on ? 'on' : 'off'); } catch {}
  });
  host.append(button);
}

let stock = null;
function mountStock() {
  if (!admin || !stock) return;
  const tab = document.querySelector('.ap-tab.on')?.dataset.tab;
  const panel = document.getElementById('apPanel');
  if (!panel || !['overview', 'accounts'].includes(tab) || panel.querySelector('#apSmartStock')) return;
  const card = document.createElement('section');
  card.id = 'apSmartStock';
  card.className = 'ap-smart-stock';
  const title = document.createElement('strong');
  title.textContent = 'تنبيهات المخزون والحسابات الأم';
  card.append(title);
  const lines = [
    ...stock.lowServices.map(item => `${item.serviceType}: ${item.availableSlots} مقاعد جاهزة، أقل من حد ${stock.threshold}`),
    ...stock.expiringAccounts.map(item => `${item.mailboxAlias}: ينتهي خلال 72 ساعة، و${item.affectedSeats} من عملائه لديهم أكثر من أسبوع`),
  ];
  const detail = document.createElement('p');
  detail.textContent = lines.length ? lines.join(' • ') : 'المخزون والحسابات الأم ضمن الحدود الحالية.';
  card.classList.toggle('attention', Boolean(lines.length));
  card.append(detail);
  panel.querySelector('.ap-section-head')?.after(card);
}

async function refreshAdminOps() {
  if (!admin || !document.querySelector('.ap-actions')) return;
  const healthBadge = document.querySelector('.ap-health');
  if (healthBadge) {
    try {
      const response = await fetch('/api/health', { cache:'no-store' });
      const data = await response.json();
      healthBadge.classList.toggle('is-degraded', !data.ok);
      if (healthBadge.lastChild?.nodeType === Node.TEXT_NODE) healthBadge.lastChild.textContent = data.ok ? ' النظام متصل' : ' النظام يحتاج مراجعة';
      healthBadge.title = Object.entries(data.checks || {}).map(([name, item]) => `${name}: ${item.detail}`).join(' | ');
    } catch {
      healthBadge.classList.add('is-degraded');
      if (healthBadge.lastChild?.nodeType === Node.TEXT_NODE) healthBadge.lastChild.textContent = ' تعذر فحص النظام';
    }
  }
  try {
    const response = await fetch('/api/admin/operations?_route=stock-summary', { cache:'no-store' });
    if (!response.ok) return;
    stock = await response.json();
    document.getElementById('apSmartStock')?.remove();
    mountStock();
  } catch {}
}

function mount() {
  mountPrivacyButton();
  markSensitive(admin ? document.querySelector('#dashboard') : document.querySelector('#portal, main'));
  mountStock();
  if (admin && !opsStarted && document.querySelector('.ap-actions')) {
    opsStarted = true;
    refreshAdminOps();
    setInterval(refreshAdminOps, 60_000);
  }
}
let opsStarted = false;
document.addEventListener('DOMContentLoaded', () => {
  mount();
  const observer = new MutationObserver(() => mount());
  observer.observe(document.body, { childList:true, subtree:true });
});
