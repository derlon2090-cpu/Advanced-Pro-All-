import { ServiceIcon, serviceMeta } from './service-meta.js';
import { renewalUrl } from './subscription-renewal-client.js';
import { getBindAnchor } from './device-bind-client.js';

const storageKey = 'advpro_verified_resume';
const databaseName = 'advanced-pro-verified-resume';
const storeName = 'keys';
const keyId = 'primary';

const openDb = () => new Promise((resolve, reject) => {
  if (!('indexedDB' in window)) return resolve(null);
  const request = indexedDB.open(databaseName, 1);
  request.onupgradeneeded = () => request.result.createObjectStore(storeName);
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

const transact = async (mode, callback) => {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName, mode);
    const request = callback(transaction.objectStore(storeName));
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error);
  });
};

const encryptionKey = async () => {
  let key = await transact('readonly', store => store.get(keyId));
  if (key) return key;
  key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  await transact('readwrite', store => store.put(key, keyId));
  return key;
};

const toBase64Url = bytes => {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
};

const fromBase64Url = value => {
  const normalized = String(value || '').replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(normalized + '='.repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, character => character.charCodeAt(0));
};

const validToken = value => /^[a-zA-Z0-9_-]{16,128}$/.test(String(value || ''));
const validOrder = value => /^\d{1,30}$/.test(String(value || ''));
export const mergeVerifiedResumes = (payload, previous = []) => [
  payload,
  ...previous.filter(item => item?.order_number !== payload.order_number && validToken(item?.tracking_token) && Date.parse(item?.expires_at) > Date.now()),
].slice(0, 5);

export function clearVerifiedResume() {
  try { localStorage.removeItem(storageKey); } catch {}
}

const readEncryptedResumes = async () => {
  const record = JSON.parse(localStorage.getItem(storageKey) || 'null');
  if (record?.v !== 1 || !record.iv || !record.data) return [];
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64Url(record.iv) },
    await encryptionKey(), fromBase64Url(record.data),
  );
  const value = JSON.parse(new TextDecoder().decode(decrypted));
  return Array.isArray(value) ? value : [value];
};

export async function saveVerifiedResume({ order, token } = {}) {
  const orderNumber = String(order?.order_number || '').replace(/\D/g, '');
  const expiresAt = new Date(order?.expires_at || '').getTime();
  if (!order?.device_verified || !validOrder(orderNumber) || !validToken(token) || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) return false;
  try {
    const payload = {
      order_number: orderNumber,
      tracking_token: String(token),
      product_title: serviceMeta(order).name,
      expires_at: new Date(expiresAt).toISOString(),
      device_bind_hint: true,
      renewal_url: order.renewal_url || null,
    };
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const previous = await readEncryptedResumes().catch(() => []);
    const resumes = mergeVerifiedResumes(payload, previous);
    const encoded = new TextEncoder().encode(JSON.stringify(resumes));
    const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await encryptionKey(), encoded);
    localStorage.setItem(storageKey, JSON.stringify({ v: 1, iv: toBase64Url(iv), data: toBase64Url(new Uint8Array(encrypted)) }));
    return true;
  } catch {
    return false;
  }
}

export async function loadVerifiedResumes({ includeExpired = false } = {}) {
  try {
    const payloads = await readEncryptedResumes();
    const trusted = [];
    for (const payload of payloads) {
      const expiresAt = new Date(payload?.expires_at).getTime();
      if (!validOrder(payload?.order_number) || !validToken(payload?.tracking_token) || !payload?.device_bind_hint || !Number.isFinite(expiresAt) || (!includeExpired && expiresAt <= Date.now())) continue;
      if (!await getBindAnchor(payload.tracking_token)) continue;
      trusted.push(payload);
    }
    if (!trusted.length) clearVerifiedResume();
    return trusted;
  } catch {
    clearVerifiedResume();
    return [];
  }
}

export async function loadVerifiedResume(options) {
  return (await loadVerifiedResumes(options))[0] || null;
}

const injectStyles = () => {
  if (document.getElementById('verifiedResumeStyles')) return;
  const style = document.createElement('style');
  style.id = 'verifiedResumeStyles';
  style.textContent = `
    .verified-resume-slot:empty{display:none}.verified-resume-slot{margin:0 0 12px;container-type:inline-size}
    .verified-resume-switcher{width:100%;margin:0 0 8px;padding:8px 10px;border:1px solid rgba(255,255,255,.22);border-radius:9px;background:#111a2e;color:#f8fafc;font:700 12px Tahoma,Arial,sans-serif}
    .verified-resume-skeleton{height:56px;border-radius:14px;background:#182238}
    .verified-resume-pill{direction:rtl;padding:7px 10px;border-radius:13px;background:linear-gradient(120deg,color-mix(in srgb,var(--brand) 12%,#101724),#121926);border:1px solid color-mix(in srgb,var(--brand) 32%,#222b39)}
    .verified-resume-info{display:flex;align-items:center;gap:8px;text-align:right}
    .verified-resume-copy{flex:1;min-width:0}
    .verified-resume-title{display:flex;align-items:center;gap:4px 7px;flex-wrap:wrap;font-size:13.5px;font-weight:800;color:#f8fafc;line-height:1.6}
    .verified-resume-title bdi{font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
    .verified-resume-title small{color:#6ee7b7;background:#10b98120;border-radius:20px;padding:1px 7px;font-size:10px}
    .verified-resume-title small[data-renew]{color:#fed7aa;background:#f4752120}
    .verified-resume-meta{display:block;font-size:12px;color:#aab8cb;overflow-wrap:anywhere;line-height:1.5;text-wrap:balance}
    .verified-resume-pill .verified-resume-dismiss{display:grid;place-items:center;flex:none;width:40px;height:40px;min-height:0;padding:0;margin-inline-end:-6px;background:none;border:0;color:#94a3b8;cursor:pointer;box-shadow:none;font:20px/1 Arial}
    .verified-resume-dismiss span{width:28px;line-height:28px;border-radius:50%}
    .verified-resume-dismiss:hover span{color:white;background:#ffffff12}
    .verified-resume-pill .verified-resume-go{display:flex;align-items:center;justify-content:center;flex:none;position:relative;gap:3px;margin:0;padding:0 9px;width:auto;height:28px;min-height:28px;border:0;border-radius:99px;background:linear-gradient(105deg,var(--brand),color-mix(in srgb,var(--brand) 74%,black));color:white;cursor:pointer;font:800 11px Cairo,Tahoma,sans-serif}
    .verified-resume-go::before{content:"";position:absolute;inset:-7px 0}
    .verified-resume-go svg{width:13px;height:13px}
    @container (max-width:380px){
      .verified-resume-title small:not([data-renew]){display:none}
      .verified-resume-pill .verified-resume-go{font-size:10.5px;padding:0 7px;height:26px;min-height:26px}
      .verified-resume-meta{font-size:11px}
      .verified-resume-info{gap:6px}
    }
    @container (max-width:340px){
      .verified-resume-pill{padding-inline:8px}
      .verified-resume-title{font-size:13px}
      .verified-resume-pill .verified-resume-dismiss{margin-inline-end:-8px}
      .verified-resume-meta .remaining-label{display:none}
      .remaining-days:not(:empty)::before{content:" •"}
      .verified-resume-meta{font-size:10.5px}
    }
    @container (max-width:300px){
      .verified-resume-pill{padding-inline:6px}
      .verified-resume-info{gap:4px}
      .verified-resume-title{font-size:12px}
      .verified-resume-pill .verified-resume-go{padding:0 5px;font-size:10px;gap:2px}
      .verified-resume-go svg{width:12px}
      .verified-resume-meta{font-size:10px}
    }
  `;
  document.head.append(style);
};

export async function mountVerifiedResume({ container, input, onResume } = {}) {
  if (!container || !input) return null;
  container.classList.add('verified-resume-slot');
  container.innerHTML = '<div class="verified-resume-skeleton" role="status" aria-label="جارٍ التحقق من الاشتراك الموثّق"></div>';
  injectStyles();
  const payloads = await loadVerifiedResumes({ includeExpired: true });
  container.replaceChildren();
  if (!payloads.length || !container.isConnected) return null;
  let payload = payloads[0];
  const pill = document.createElement('div');
  pill.className = 'verified-resume-pill';
  pill.innerHTML = `<div class="verified-resume-info">
    <div class="verified-resume-copy">
      <strong class="verified-resume-title"><span>طلب <bdi dir="ltr"></bdi></span><small></small></strong>
      <span class="verified-resume-meta"><bdi></bdi><span class="remaining-label"></span><span class="remaining-days"></span></span>
    </div>
    <button class="verified-resume-go" type="button"><span></span><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M20 12H4m7 7-7-7 7-7"/></svg></button>
    <button class="verified-resume-dismiss" type="button" aria-label="إخفاء العودة السريعة"><span>×</span></button>
  </div>`;
  const go = pill.querySelector('.verified-resume-go');
  let expiry, refreshTimer;
  const renderSelected = () => {
    const { name, color } = serviceMeta(payload);
    expiry = Date.parse(payload.expires_at);
    const remaining = expiry - Date.now();
    const renew = remaining <= 72 * 3600000;
    const status = pill.querySelector('.verified-resume-title small');
    status.textContent = remaining <= 0 ? 'منتهي' : renew ? 'ينتهي قريبًا' : 'جاهز';
    status.toggleAttribute('data-renew', renew);
    pill.style.setProperty('--brand', color);
    pill.querySelector('img')?.remove();
    pill.querySelector('.verified-resume-info').prepend(ServiceIcon(payload, 36));
    pill.querySelector('.verified-resume-title bdi').textContent = '#' + payload.order_number;
    pill.querySelector('.verified-resume-meta bdi').textContent = name;
    pill.querySelector('.remaining-label').textContent = remaining > 0 ? ' • متبقي' : '';
    pill.querySelector('.remaining-days').textContent = remaining > 0 ? ' ' + Math.ceil(remaining / 86400000) + ' يوم' : '';
    go.querySelector('span').textContent = remaining <= 0 ? 'جدّد الآن' : renew ? 'تجديد' : 'دخول سريع';
    clearTimeout(refreshTimer);
    if (remaining > 0) refreshTimer = setTimeout(renderSelected, remaining % 86400000 || 86400000);
  };
  const resume = async () => {
    if (expiry - Date.now() <= 72 * 3600000) return location.assign(renewalUrl(payload.renewal_url));
    input.value = payload.order_number;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
    await onResume?.(payload);
  };
  go.addEventListener('click', resume);
  pill.querySelector('.verified-resume-dismiss').addEventListener('click', () => {
    clearTimeout(refreshTimer);
    container.replaceChildren();
  });
  if (payloads.length > 1) {
    const switcher = document.createElement('select');
    switcher.className = 'verified-resume-switcher';
    switcher.setAttribute('aria-label', 'التبديل بين طلباتك الموثّقة');
    payloads.forEach((item, index) => { const option = document.createElement('option'); option.value = String(index); option.textContent = `طلب #${item.order_number} • ${serviceMeta(item).name}`; switcher.append(option); });
    switcher.addEventListener('change', () => { payload = payloads[Number(switcher.value)] || payloads[0]; renderSelected(); });
    container.append(switcher);
  }
  container.append(pill);
  renderSelected();
  return payload;
}
