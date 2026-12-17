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
      product_title: String(order.product_title || order.product_name || 'اشتراكك'),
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
    .verified-resume-slot:empty{display:none}.verified-resume-slot{margin:0 0 12px}
    .verified-resume-switcher{width:100%;margin:0 0 8px;padding:8px 10px;border:1px solid rgba(255,255,255,.22);border-radius:9px;background:#111a2e;color:#f8fafc;font:700 12px Tahoma,Arial,sans-serif}
    .verified-resume-dot[hidden]{display:none}
    .verified-resume-pill{position:relative;display:flex;direction:rtl;align-items:center;justify-content:space-between;gap:12px;width:100%;min-height:68px;padding:11px 13px;border:1px solid rgba(234,88,12,.38);border-radius:14px;background:linear-gradient(135deg,rgba(234,88,12,.13),rgba(124,45,18,.08));color:#f8fafc;box-shadow:inset 0 1px rgba(255,255,255,.035),0 12px 32px rgba(2,6,23,.18);cursor:pointer;transition:border-color .2s,background .2s,box-shadow .2s,transform .2s;text-align:right}
    .verified-resume-skeleton{height:68px;border-radius:14px;background:linear-gradient(90deg,#182238 20%,#273248 45%,#182238 70%);background-size:200% 100%;animation:resumeShimmer 1.3s infinite}
    @keyframes resumeShimmer{to{background-position:-200% 0}}
    .verified-resume-pill:hover,.verified-resume-pill:focus-visible{border-color:#fb923c;background:linear-gradient(135deg,rgba(234,88,12,.19),rgba(124,45,18,.12));box-shadow:0 0 0 3px rgba(234,88,12,.13),0 14px 36px rgba(2,6,23,.28);transform:translateY(-1px);outline:0}
    .verified-resume-info{min-width:0;display:flex;align-items:center;gap:10px;flex:1}.verified-resume-shield{position:relative;flex:0 0 34px;width:34px;height:34px;display:grid;place-items:center;border:1px solid rgba(52,211,153,.28);border-radius:11px;background:rgba(6,78,59,.42);color:#86efac;font-size:16px}.verified-resume-dot{position:absolute;top:-2px;right:-2px;width:8px;height:8px;border:2px solid #0b1224;border-radius:50%;background:#34d399;box-shadow:0 0 0 0 rgba(52,211,153,.5);animation:verifiedResumePulse 1.8s infinite}
    .verified-resume-copy{min-width:0;display:flex;flex-direction:column;line-height:1.45}.verified-resume-title{overflow:hidden;color:#f8fafc;font-size:13px;font-weight:900;text-overflow:ellipsis;white-space:nowrap}.verified-resume-meta{overflow:hidden;color:#94a3b8;font-size:11.5px;font-weight:700;text-overflow:ellipsis;white-space:nowrap}
    .verified-resume-actions{display:flex;align-items:center;gap:7px;flex:0 0 auto}.verified-resume-go{display:inline-flex;align-items:center;justify-content:center;min-height:36px;padding:7px 11px;border-radius:999px;background:#ea580c;color:#fff;font-size:11.5px;font-weight:900;white-space:nowrap;box-shadow:0 8px 20px rgba(234,88,12,.24)}.verified-resume-dismiss{position:relative;z-index:2;display:grid;place-items:center;width:28px;height:28px;padding:0;border:1px solid rgba(255,255,255,.1);border-radius:50%;background:rgba(7,13,29,.66);color:#94a3b8;font:700 17px/1 Arial,sans-serif;cursor:pointer}.verified-resume-dismiss:hover{border-color:rgba(251,146,60,.5);color:#fed7aa}
    @keyframes verifiedResumePulse{70%{box-shadow:0 0 0 7px rgba(52,211,153,0)}100%{box-shadow:0 0 0 0 rgba(52,211,153,0)}}
    @media(max-width:520px){.verified-resume-pill{gap:8px;padding:10px}.verified-resume-info{gap:8px}.verified-resume-shield{flex-basis:31px;width:31px;height:31px}.verified-resume-go{min-height:34px;padding-inline:9px;font-size:10.5px}.verified-resume-dismiss{width:25px;height:25px}.verified-resume-title{font-size:12px}.verified-resume-meta{font-size:10.5px}}
    @media(max-width:390px){.verified-resume-pill{align-items:stretch;flex-direction:column}.verified-resume-actions{justify-content:flex-end}.verified-resume-go{flex:1}}@media(prefers-reduced-motion:reduce){.verified-resume-pill,.verified-resume-dot{animation:none;transition:none}}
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
  pill.setAttribute('role', 'button');
  pill.tabIndex = 0;
  pill.setAttribute('aria-label', `متابعة الاشتراك الموثّق، طلب رقم ${payload.order_number}`);
  pill.innerHTML = `<span class="verified-resume-info"><span class="verified-resume-shield" aria-hidden="true">♢<i class="verified-resume-dot"></i></span><span class="verified-resume-copy"><strong class="verified-resume-title"></strong><small class="verified-resume-meta"></small></span></span><span class="verified-resume-actions"><span class="verified-resume-go">دخول سريع ←</span><button class="verified-resume-dismiss" type="button" aria-label="إخفاء العودة السريعة">×</button></span>`;
  let expiry = Date.parse(payload.expires_at), refreshTimer;
  const showExpiry = () => {
    pill.querySelector('.verified-resume-title').textContent = 'انتهى اشتراكك السابق (#' + payload.order_number + ')';
    pill.querySelector('.verified-resume-meta').textContent = payload.product_title;
    pill.querySelector('.verified-resume-go').textContent = 'جدّد الآن ←';
    const dot = pill.querySelector('.verified-resume-dot'); if (dot) dot.hidden = true;
    pill.setAttribute('aria-label', 'انتهى اشتراكك السابق (#' + payload.order_number + ') — جدّد الآن');
  };
  const renderSelected = () => {
    expiry = Date.parse(payload.expires_at);
    const expiringSoon = expiry > Date.now() && expiry - Date.now() <= 72 * 3600000;
    pill.setAttribute('aria-label', `متابعة الاشتراك الموثّق، طلب رقم ${payload.order_number}`);
    pill.querySelector('.verified-resume-go').textContent = expiringSoon ? 'جدّد نفس ملفك ←' : 'دخول سريع ←';
    const dot = pill.querySelector('.verified-resume-dot'); if (dot) dot.hidden = false;
    pill.querySelector('.verified-resume-title').textContent = `${expiringSoon ? 'اقترب انتهاء اشتراكك' : 'اشتراكك الموثّق جاهز'} • طلب #${payload.order_number}`;
    pill.querySelector('.verified-resume-meta').textContent = `${payload.product_title} • متبقي ${Math.max(1, Math.ceil((expiry - Date.now()) / 86400000))} يوم`;
    if (expiry <= Date.now()) showExpiry();
    clearTimeout(refreshTimer);
    if (expiry > Date.now()) refreshTimer = setTimeout(() => { if (pill.isConnected) showExpiry(); }, Math.min(expiry - Date.now(), 2147483647));
  };
  const resume = async () => {
    if (expiry - Date.now() <= 72 * 3600000) return location.assign(renewalUrl(payload.renewal_url));
    input.value = payload.order_number;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
    await onResume?.(payload);
  };
  pill.addEventListener('click', event => { if (!event.target.closest('.verified-resume-dismiss')) resume(); });
  pill.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); resume(); } });
  pill.querySelector('.verified-resume-dismiss').addEventListener('click', event => { event.stopPropagation(); pill.remove(); });
  if (payloads.length > 1) {
    const switcher = document.createElement('select');
    switcher.className = 'verified-resume-switcher';
    switcher.setAttribute('aria-label', 'التبديل بين طلباتك الموثّقة');
    payloads.forEach((item, index) => { const option = document.createElement('option'); option.value = String(index); option.textContent = `طلب #${item.order_number} • ${item.product_title}`; switcher.append(option); });
    switcher.addEventListener('change', () => { payload = payloads[Number(switcher.value)] || payloads[0]; renderSelected(); });
    container.append(switcher);
  }
  container.append(pill);
  renderSelected();
  return payload;
}
