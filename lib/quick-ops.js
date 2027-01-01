const storageKey = 'advpro-privacy-blur';
const admin = location.hostname === 'waleed.advpro.app' || location.pathname.startsWith('/admin');
try { if (admin && sessionStorage.getItem(storageKey) === 'on') document.documentElement.classList.add('privacy-blur'); } catch {}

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
  if (!admin || document.getElementById('apPrivacyToggle')) return;
  const host = document.querySelector('.ap-actions');
  if (!host) return;
  const button = document.createElement('button');
  button.id = 'apPrivacyToggle';
  button.type = 'button';
  button.className = 'ap-privacy-toggle';
  button.setAttribute('aria-label', 'تبديل وضع الخصوصية');
  button.innerHTML = '<svg class="ap-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M2 12Q12 -4 22 12Q12 28 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>وضع الخصوصية';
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
  if (!panel || !['overview', 'accounts'].includes(tab) || document.getElementById('apSmartStock')) return;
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
  if (tab === 'overview') {
    const manage = document.createElement('button');
    manage.className = 'ap-btn';
    manage.textContent = 'إدارة المخزون';
    manage.onclick = () => document.querySelector('[data-tab="accounts"]')?.click();
    card.append(manage);
    document.getElementById('apAlerts')?.append(card);
  } else if (lines.length) panel.append(card);
}


const adminVisible=()=>admin&&!document.hidden&&navigator.onLine!==false&&document.querySelector('.ap-actions');
let health,checkedAt=0,checking=false,stockDirty=true,stockBusy=false;
function paintHealth(){
  const badge=document.querySelector('.ap-health');
  if(!badge||!health)return;
  badge.classList.toggle('is-degraded',!health.ok);
  if(badge.lastChild?.nodeType===Node.TEXT_NODE)badge.lastChild.textContent=health.label;
  badge.title=health.title;
  badge.setAttribute('aria-busy','false');
}
async function refreshAdminOps() {
  if(!adminVisible())return;
  if(stockDirty)void refreshStock();
  if(checking||Date.now()-checkedAt<300000)return;
  checking=true;
  try{
    const response=await fetch('/api/health',{cache:'no-store',signal:AbortSignal.timeout(20000)});
    const data=await response.json();
    if(typeof data.ok!=='boolean')throw new Error();
    health={ok:data.ok,label:data.ok?' النظام مستقر':' النظام يحتاج مراجعة',
      title:Object.entries(data.checks||{}).map(([name,item])=>name+': '+item.detail).join(' | ')};
  }catch{
    health={ok:false,label:' تعذر فحص النظام',title:''};
  }finally{
    checkedAt=Date.now();checking=false;paintHealth();
  }
}
document.addEventListener('admin-stock-changed',()=>{stockDirty=true;void refreshStock()});
async function refreshStock(){
  if(!adminVisible()||stockBusy)return;
  stockBusy=true;stockDirty=false;
  let failed=false;
  try{
    const response=await fetch('/api/admin/operations?_route=stock-summary',{cache:'no-store',signal:AbortSignal.timeout(15000)});
    if(!response.ok)throw new Error();
    stock=await response.json();
    document.getElementById('apSmartStock')?.remove();
    mountStock();
  }catch{failed=true;stockDirty=true}
  finally{
    stockBusy=false;
    if(!failed&&stockDirty)void refreshStock();
  }
}

function mount() {
  mountPrivacyButton();
  if (admin) markSensitive(document.querySelector('#dashboard'));
  mountStock();
  const toolbar = document.querySelector('.ap-actions');
  if (admin && toolbar && toolbar !== lastToolbar) {
    lastToolbar = toolbar;
    paintHealth();
    refreshAdminOps();
    if (!refreshTimer) {
      refreshTimer=setInterval(refreshAdminOps,60_000);
      document.addEventListener('visibilitychange',refreshAdminOps);
      window.addEventListener('online',refreshAdminOps);
    }
  }
}
let lastToolbar, refreshTimer;
document.addEventListener('DOMContentLoaded', () => {
  mount();
  const observer = new MutationObserver(() => mount());
  observer.observe(document.body, { childList:true, subtree:true });
});
