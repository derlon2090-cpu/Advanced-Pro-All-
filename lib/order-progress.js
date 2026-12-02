import { expiryError } from './subscription-renewal-client.js';
import { collectDeviceDna } from './device-dna.js';
import { getBindAnchor, saveBindAnchor } from './device-bind-client.js';
import { officialHosts } from './host-routing.js';
import { isInAppBrowser } from './browser-context.js';

const root = document.documentElement;
const progressCard = () => document.getElementById('orderProgress');
const field = selector => progressCard()?.querySelector(selector);
const embedded = isInAppBrowser(navigator.userAgent);
const handoffPattern = /^#open=(\d{1,12}\.[a-f0-9]{64})$/;
const lookupHosts = new Map([
  ['orders', officialHosts.app],
  ['chatgpt', officialHosts.chatgpt],
  ['crunchyroll', officialHosts.crunchyroll],
  ['warranty', officialHosts.compensate],
]);
const verificationRequest = body => json('/api/public/verify-device', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

export function setOrderProgress(stage) {
  if (embedded && progressCard()) {
    root.dataset.orderProgress = 'webview';
    return;
  }
  if (!stage || !progressCard()) { delete root.dataset.orderProgress; return; }
  root.dataset.orderProgress = stage;
}

if (embedded) {
  setOrderProgress('webview');
  field('[data-copy-portal]')?.addEventListener('click', async () => {
    const url = new URL(location.href);
    url.hash = '';
    const status = field('[data-copy-portal-status]');
    if (!status) return;
    try {
      await navigator.clipboard.writeText(url.href);
      status.textContent = 'تم نسخ الرابط.';
    } catch {
      const fallback = field('[data-copy-portal-fallback]');
      if (!fallback) {
        status.textContent = 'انسخ الرابط من شريط العنوان وافتحه في متصفحك الأساسي.';
        return;
      }
      fallback.hidden = false;
      fallback.value = url.href;
      fallback.select();
      status.textContent = 'انسخ الرابط المحدد وافتحه في متصفحك الأساسي.';
    }
  });
}

async function json(url, options) {
  const response = await fetch(url, options);
  const data = await response.json().catch(() => ({}));
  return { response, data };
}

export async function previewOrder(token) {
  const { response, data } = await json('/api/public/track?view=verification&token=' + encodeURIComponent(token), { cache: 'no-store' });
  if (!response.ok || !data.order) throw expiryError(data, 'تعذر العثور على الطلب.');
  return data.order;
}

async function submitVerification(token, dna, handoff) {
  const post = body => verificationRequest({ token, ...body });
  const { response, data } = await post({ action: 'challenge' });
  if (!response.ok || !data.challenge) throw expiryError(data, 'تعذر بدء التحقق من الجهاز.');
  const bindAnchor = await getBindAnchor(token);
  return post({ ...dna, action: 'verify', challenge: data.challenge, bindAnchor, handoff });
}

function requestMismatchAction(data, { token, dna, handoff }) {
  const title = field('[data-mismatch-title]');
  const device = field('[data-authorized-device]');
  const detail = field('[data-mismatch-detail]');
  const other = field('[data-verification-other]');
  if (!title || !detail || !other) throw new Error(data.message || 'تعذر توثيق هذا الجهاز. افتح الطلب من المتصفح الموثّق.');
  title.textContent = data.locked ? 'تم إيقاف الوصول لحماية الاشتراك' : 'هذا الطلب موثّق على جهاز ومتصفح آخر';
  if (device) {
    device.textContent = data.bound_device_label || data.trustedDevice || data.oldDeviceName || '';
    device.parentElement?.toggleAttribute('hidden', !device.textContent);
  }
  detail.textContent = data.code === 'GEO_MISMATCH' || data.locked
    ? data.message || 'تواصل مع الدعم لمراجعة حالة الطلب.'
    : 'نقل التوثيق غير متاح حاليًا. افتح الرابط من الجهاز المصرّح له.';
  const form = field('[data-device-transfer]');
  const input = field('[data-transfer-proof]');
  const status = field('[data-transfer-status]');
  const submit = form?.querySelector('button');
  const ownershipRequired = data.deviceReset?.ownershipRequired ?? true;
  const used = field('[data-transfer-used]');
  const label = field('[data-transfer-label]');
  const canTransfer = data.code === 'DEVICE_MISMATCH' && data.can_reset_device === true && form && input && submit && label && status;
  const transferUsed = data.code === 'DEVICE_MISMATCH' && data.resets_used >= data.resets_limit;
  used?.toggleAttribute('hidden', !transferUsed);
  detail.hidden = transferUsed || Boolean(canTransfer);
  form?.toggleAttribute('hidden', !canTransfer);
  setOrderProgress('mismatch');
  (canTransfer ? input : other).focus({ preventScroll: true });
  return new Promise(resolve => {
    const finish = result => {
      other.onclick = null;
      if (form) form.onsubmit = null;
      resolve(result);
    };
    other.onclick = () => finish(null);
    if (!canTransfer) return;
    input.value = '';
    input.maxLength = ownershipRequired ? 254 : 80;
    label.textContent = ownershipRequired
      ? 'البريد الإلكتروني أو رقم الجوال المسجّل (يمكن إدخال آخر 4 أرقام)'
      : 'رمز النقل من بطاقة الجهاز الموثّق';
    status.textContent = '';
    submit.disabled = false;
    form.onsubmit = async event => {
      event.preventDefault();
      other.disabled = submit.disabled = true;
      status.textContent = '';
      try {
        const initial = await verificationRequest({ token, action: 'challenge' });
        if (!initial.response.ok || !initial.data.challenge) throw new Error(initial.data.message || 'تعذر بدء نقل الجهاز.');
        const proof = input.value.trim();
        const result = await json('/api/public/orders/reset-device', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ...dna, tracking_token: token, challenge: initial.data.challenge, handoff,
            ...(ownershipRequired ? { ownerProof: proof } : { transferCode: proof }),
          }),
        });
        if (result.data.code === 'DEVICE_RESET_USED') {
          form.hidden = true;
          used?.removeAttribute('hidden');
          other.disabled = false;
          other.focus({ preventScroll: true });
          return;
        }
        if (!result.response.ok || !result.data.allowed) throw new Error(result.data.message || 'تعذر نقل الجهاز.');
        finish(result.data);
      } catch (error) {
        status.textContent = error.message;
      } finally {
        other.disabled = submit.disabled = false;
      }
    };
  });
}

export async function verifyOrderDevice({ token, onOtherOrder, onMismatch, handoff = false }) {
  if (embedded) return false;
  const pill = field('[data-verification-device]');
  if (pill) pill.hidden = true;
  setOrderProgress('verify');
  const dna = await collectDeviceDna();
  if (pill?.isConnected) {
    pill.textContent = dna.deviceName || 'الجهاز الحالي';
    pill.hidden = false;
  }
  const { response, data } = await submitVerification(token, dna, handoff);
  let verified = response.ok && data.allowed ? data : null;
  if (!verified) {
    if (response.status !== 403) throw expiryError(data, 'تعذر التحقق من الجهاز.');
    if (data.code === 'DEVICE_MISMATCH' && data.can_reset_device !== true) onMismatch?.(data);
    verified = await requestMismatchAction(data, { token, dna, handoff });
    if (!verified) {
      setOrderProgress();
      onOtherOrder();
      return false;
    }
  }
  const canonicalToken = verified.trackingToken || token;
  if (verified.bindAnchor) await saveBindAnchor(canonicalToken, verified.bindAnchor);
  if (!handoff) return true;
  if (!verified.proof || !handoffPattern.test('#open=' + verified.proof)) throw new Error('تعذر فتح صفحة التفاصيل. أعد الاستعلام.');
  return { proof: verified.proof, token: canonicalToken };
}

async function showDeviceTransferInstructions(token, reset, button, instructions) {
  button.disabled = true;
  instructions.hidden = false;
  instructions.textContent = 'افتح رابط الطلب على الجهاز الجديد، ثم اختر نقل الاشتراك وتوثيق هذا الجهاز.';
  try {
    if (reset.ownershipRequired) {
      instructions.append(' استخدم البريد الإلكتروني أو رقم الجوال المسجّل لتأكيد الملكية.');
      return;
    }
    const bindAnchor = await getBindAnchor(token);
    const { response, data } = await verificationRequest({ token, action: 'transfer-code', bindAnchor });
    if (!response.ok || !data.transferCode) throw new Error(data.message || 'تعذر إصدار رمز النقل.');
    instructions.append(' أدخل هذا الرمز خلال 10 دقائق.');
    const code = document.createElement('output');
    code.dir = 'ltr';
    code.textContent = data.transferCode;
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.textContent = 'نسخ رمز النقل ⧉';
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(data.transferCode);
        copy.textContent = 'تم نسخ رمز النقل';
      } catch {
        copy.textContent = 'انسخ الرمز المعروض يدويًا';
      }
    };
    instructions.append(code, copy);
  } catch (error) {
    instructions.textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

export function mountDeviceTransfer(container, token, reset) {
  container?.querySelector('.device-transfer-instructions')?.remove();
  if (!container || !reset) return;
  const section = document.createElement('div');
  section.className = 'device-transfer-instructions';
  section.textContent = 'فرصة نقل الجهاز: ' + (reset.used === 1 ? 'مستخدم (0 / 1)' : reset.available ? 'متاح (1 / 1)' : 'غير متاح حاليًا');
  if (reset.available && reset.used === 0) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'device-transfer-button';
    button.textContent = 'نقل لجهاز آخر';
    const instructions = document.createElement('div');
    instructions.hidden = true;
    instructions.setAttribute('role', 'status');
    button.onclick = () => showDeviceTransferInstructions(token, reset, button, instructions);
    section.append(button, instructions);
  }
  container.append(section);
}

export async function openOrderDetails({ token, destination, onOtherOrder }) {
  const url = new URL(destination, location.origin);
  const customerHosts = [...lookupHosts.values()];
  if (!/^[a-zA-Z0-9_-]{16,256}$/.test(token || '') || url.pathname.split('/').filter(Boolean).at(-1) !== token
    || (url.origin !== location.origin && (url.protocol !== 'https:' || !customerHosts.includes(url.host)))) {
    throw new Error('تعذر تجهيز رابط الطلب. حاول مجددًا.');
  }
  const verified = await verifyOrderDevice({ token, onOtherOrder, handoff: true });
  if (!verified) return false;
  const proof = verified.proof;
  url.pathname = '/' + encodeURIComponent(verified.token);
  setOrderProgress('success');
  await new Promise(resolve => setTimeout(resolve, 180));
  setOrderProgress('details');
  const source = [...lookupHosts].find(([, host]) => host === location.host)?.[0];
  if (source && url.origin !== location.origin) url.searchParams.set('from', source);
  url.hash = 'open=' + proof;
  location.assign(url);
  return true;
}

export function returnToOrderLookup(fallback = '/') {
  const source = lookupHosts.get(new URL(location.href).searchParams.get('from'));
  location.replace(source ? `https://${source}/` : fallback);
}

export async function resumeOrderDetails(token, endpoint) {
  if (embedded) return null;
  const proof = location.hash.match(handoffPattern)?.[1];
  if (!proof) return null;
  const url = new URL(location.href);
  url.hash = '';
  history.replaceState(history.state, '', url);
  setOrderProgress('details');
  const { response, data } = await json(endpoint, {
    cache: 'no-store', headers: { 'x-order-details-proof': proof },
  });
  if (response.status === 403 && data.code === 'DETAILS_HANDOFF_REJECTED') return null;
  if (!response.ok) throw expiryError(data, 'تعذر فتح تفاصيل الطلب.');
  const bindAnchor = response.headers.get('x-device-bind-anchor');
  if (!bindAnchor) return null;
  await saveBindAnchor(token, bindAnchor);
  return data;
}

export async function revealVerified(loadDetails) {
  setOrderProgress('success');
  const delay = new Promise(resolve => setTimeout(resolve, 180)).then(() => setOrderProgress('details'));
  const [details] = await Promise.allSettled([loadDetails(), delay]);
  if (details.status === 'rejected') throw details.reason;
  return details.value;
}

window.addEventListener('pageshow', event => {
  if (event.persisted && ['success', 'details'].includes(root.dataset.orderProgress)) setOrderProgress();
});
