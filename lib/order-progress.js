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
      field('[data-copy-portal]').textContent = 'تم النسخ ✓';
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

export async function fetchOrderRequest(url, options) {
  try { return await fetch(url, { ...options, signal: options?.signal || AbortSignal.timeout(20000) }); }
  catch (error) { if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new Error('استغرق تحميل الطلب وقتًا أطول من المعتاد. حاول مجددًا.'); throw error; }
}

async function json(url, options) {
  const response = await fetchOrderRequest(url, options);
  const data = await response.json().catch(() => ({}));
  return { response, data };
}

export async function previewOrder(token) {
  const { response, data } = await json('/api/public/track?view=verification&token=' + encodeURIComponent(token), { cache: 'no-store' });
  if (!response.ok || !data.order) throw expiryError(data, 'تعذر العثور على الطلب.');
  return data.order;
}

async function submitVerification(token, dna, handoff, phoneLast4 = '') {
  const post = body => verificationRequest({ token, ...body });
  const bindAnchor = await getBindAnchor(token);
  const { response, data } = await post({ action: 'challenge', bindAnchor });
  if (!response.ok || !data.challenge) throw expiryError(data, 'تعذر بدء التحقق من الجهاز.');
  return post({ ...dna, action: 'verify', challenge: data.challenge, bindAnchor, handoff, ...(phoneLast4 ? { phoneLast4 } : {}) });
}

function requestMismatchAction(data, { token, dna, handoff }) {
  const title = field('[data-mismatch-title]');
  const device = field('[data-authorized-device]');
  const browser = field('[data-authorized-browser]');
  const detail = field('[data-mismatch-detail]');
  const other = field('[data-verification-other]');
  if (!title || !detail || !other) throw new Error(data.message || 'تعذر توثيق هذا الجهاز. افتح الطلب من المتصفح الموثّق.');
  title.textContent = data.locked ? 'تم إيقاف الوصول لحماية الاشتراك' : 'هذا الطلب موثّق على جهاز ومتصفح آخر';
  const summary = data.code === 'DEVICE_MISMATCH' ? data.verified_device : null;
  for (const [field, value] of [[device, summary?.device], [browser, summary?.browser]]) {
    if (!field) continue;
    field.textContent = value || '';
    field.parentElement?.toggleAttribute('hidden', !field.textContent);
  }
  detail.textContent = data.code === 'GEO_MISMATCH' || data.locked
    ? data.message || 'تواصل مع الدعم لمراجعة حالة الطلب.'
    : 'افتح الرابط من الجهاز والمتصفح اللذين استخدمتهما لتوثيق الطلب.';
  const form = field('[data-device-transfer]');
  const input = field('[data-transfer-proof]');
  const confirmation = field('[data-transfer-confirm]');
  const confirmationRow = field('[data-transfer-confirm-row]');
  const status = field('[data-transfer-status]');
  const submit = form?.querySelector('button');
  const used = field('[data-transfer-used]');
  const label = field('[data-transfer-label]');
  const canTransfer = data.code === 'DEVICE_MISMATCH' && data.can_reset_device === true && form && input && submit && label && status;
  const canClaim = data.code === 'FIRST_BIND_PHONE_REQUIRED' && form && input && submit && label && status;
  const transferUsed = data.code === 'DEVICE_MISMATCH' && data.resets_used >= data.resets_limit;
  used?.toggleAttribute('hidden', !transferUsed);
  confirmationRow?.toggleAttribute('hidden', Boolean(canClaim));
  if (confirmation) confirmation.required = !canClaim;
  if (canClaim) {
    title.textContent = 'تحقق من رقم جوالك لتوثيق هذا الجهاز';
    detail.textContent = 'أدخل آخر 4 أرقام من رقم الجوال المسجل في الطلب.';
    const explanation = form.querySelector('p');
    if (explanation) explanation.textContent = 'سيصبح هذا المتصفح هو الجهاز الموثق لهذا الطلب بعد تأكيد رقم الجوال.';
    submit.textContent = 'تأكيد وتوثيق جهازي ←';
  } else {
    const explanation = form?.querySelector('p');
    if (explanation) explanation.textContent = 'سيصبح هذا المتصفح هو الموثّق لهذا الطلب في جميع البوابات. تبقّت لك فرصة نقل واحدة (1 / 1).';
    if (submit) submit.textContent = 'نقل التوثيق إلى جهازي الحالي الآن (1/1) ←';
  }
  detail.hidden = transferUsed || Boolean(canTransfer || canClaim);
  form?.toggleAttribute('hidden', !(canTransfer || canClaim));
  setOrderProgress('mismatch');
  (canTransfer || canClaim ? input : other).focus({ preventScroll: true });
  return new Promise(resolve => {
    const finish = result => {
      other.onclick = null;
      if (form) form.onsubmit = null;
      resolve(result);
    };
    other.onclick = () => finish(null);
    if (!canTransfer && !canClaim) return;
    input.value = '';
    if(confirmation)confirmation.checked=false;
    input.maxLength = 4;
    input.inputMode = 'numeric';
    input.pattern = '[0-9٠-٩۰-۹]{4}';
    label.textContent = 'آخر 4 أرقام من رقم الجوال المعتمد';
    status.textContent = '';
    submit.disabled = false;
    form.onsubmit = async event => {
      event.preventDefault();
      if(canTransfer && !confirmation?.checked){status.textContent='أكّد استهلاك فرصة النقل قبل المتابعة.';return;}
      other.disabled = submit.disabled = true;
      status.textContent = '';
      try {
        const proof = input.value.trim();
        const result = canClaim
          ? await submitVerification(token, dna, handoff, proof)
          : await (async () => {
            const initial = await verificationRequest({ token, action: 'challenge' });
            if (!initial.response.ok || !initial.data.challenge) throw new Error(initial.data.message || 'تعذر بدء نقل الجهاز.');
            return json('/api/public/orders/reset-device', {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                ...dna, tracking_token: token, challenge: initial.data.challenge, handoff,
                verificationInput: proof,
                transferConfirmed: true,
              }),
            });
          })();
        if (result.data.code === 'DEVICE_RESET_USED') {
          form.hidden = true;
          used?.removeAttribute('hidden');
          other.disabled = false;
          other.focus({ preventScroll: true });
          return;
        }
        if (result.response.status === 423) {
          submit.disabled = true;
          status.textContent = result.data.message || 'تم قفل التحقق مؤقتًا.';
          return;
        }
        if (!result.response.ok || !result.data.allowed) throw new Error(result.data.message || 'تعذر توثيق الجهاز.');
        finish(result.data);
      } catch (error) {
        status.textContent = error.message;
      } finally {
        other.disabled = false;
        if (!status.textContent.includes('قفل التحقق')) submit.disabled = false;
      }
    };
  });
}

export async function verifyOrderDevice({ token, onOtherOrder, onMismatch, handoff = false }) {
  if (embedded) return false;
  setOrderProgress('verify');
  let dnaTimeout;
  const dna = await Promise.race([
    collectDeviceDna(),
    new Promise((_, reject) => { dnaTimeout = setTimeout(() => reject(new Error('تعذر إكمال فحص الجهاز في الوقت المحدد. حاول مجددًا.')), 12000); }),
  ]).finally(() => clearTimeout(dnaTimeout));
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
  if (!handoff) return canonicalToken;
  if (!verified.proof || !handoffPattern.test('#open=' + verified.proof)) throw new Error('تعذر فتح صفحة التفاصيل. أعد الاستعلام.');
  return { proof: verified.proof, token: canonicalToken };
}

async function showDeviceTransferInstructions(token, reset, button, instructions) {
  button.disabled = true;
  instructions.hidden = false;
  instructions.textContent = 'افتح رابط الطلب على الجهاز الجديد، ثم أدخل آخر 4 أرقام من رقم الجوال المعتمد لنقل التوثيق بأمان.';
  button.disabled = false;
}

export function mountDeviceTransfer(container, token, reset, { showStatus = true } = {}) {
  container?.querySelector('.device-transfer-instructions')?.remove();
  if (!container || !reset) return;
  const canTransfer = reset.available && reset.used === 0;
  if (!showStatus && !canTransfer) return;
  const section = document.createElement('div');
  section.className = 'device-transfer-instructions';
  if (showStatus) section.textContent = 'فرصة نقل الجهاز: ' + (reset.used === 1 ? 'مستخدم (0 / 1)' : reset.available ? 'متاح (1 / 1)' : 'غير متاح حاليًا');
  if (canTransfer) {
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

export async function openOrderDetails({ token, destination, onOtherOrder, onOpenHere }) {
  const url = new URL(destination, location.origin);
  const customerHosts = [...lookupHosts.values()];
  if (!/^[a-zA-Z0-9_-]{16,256}$/.test(token || '') || url.pathname.split('/').filter(Boolean).at(-1) !== token
    || (url.origin !== location.origin && (url.protocol !== 'https:' || !customerHosts.includes(url.host)))) {
    throw new Error('تعذر تجهيز رابط الطلب. حاول مجددًا.');
  }
  const verified = await verifyOrderDevice({ token, onOtherOrder, handoff: true });
  if (!verified) return false;
  const proof = verified.proof;
  const openHere = url.origin === location.origin && onOpenHere;
  url.pathname = openHere
    ? url.pathname.replace(/[^/]+\/?$/, encodeURIComponent(verified.token))
    : '/' + encodeURIComponent(verified.token);
  setOrderProgress('details');
  const source = [...lookupHosts].find(([, host]) => host === location.host)?.[0];
  if (source && url.origin !== location.origin) url.searchParams.set('from', source);
  url.hash = 'open=' + proof;
  if (openHere) {
    history.pushState(history.state, '', url);
    window.addEventListener('popstate', () => location.reload(), { once: true });
    await onOpenHere(verified.token);
  } else {
    location.assign(url);
  }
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
  const terminal = ({ response, data }) => response.status === 429 ||
    ['SUBSCRIPTION_EXPIRED', 'ORDER_CANCELLED', 'ORDER_SUSPENDED'].includes(data.code);
  const existingAnchor = await getBindAnchor(token);
  if (existingAnchor) {
    let direct;
    try { direct = await json(endpoint, { cache: 'no-store', headers: { 'x-device-bind-anchor': existingAnchor } }); }
    catch { /* The signed handoff can still recover this request. */ }
    if (direct?.response.ok && direct.data.order?.device_verified) return direct.data;
    if (direct && terminal(direct)) throw expiryError(direct.data, 'تعذر فتح تفاصيل الطلب.');
  }
  let handoff;
  try { handoff = await json(endpoint, { cache: 'no-store', headers: { 'x-order-details-proof': proof } }); }
  catch { return null; }
  const { response, data } = handoff;
  if (!response.ok) {
    if (terminal(handoff)) throw expiryError(data, 'تعذر فتح تفاصيل الطلب.');
    return null;
  }
  const bindAnchor = response.headers.get('x-device-bind-anchor');
  if (!bindAnchor || !data.order?.device_verified) return null;
  await saveBindAnchor(token, bindAnchor);
  return data;
}

export async function revealVerified(loadDetails) {
  setOrderProgress('details');
  return loadDetails();
}

export async function confirmOrderOpened() {
  if (embedded || !progressCard() || !root.dataset.orderProgress) return;
  setOrderProgress('done');
  await new Promise(resolve => setTimeout(resolve, 500));
}

window.addEventListener('pageshow', event => {
  if (event.persisted && ['details', 'done'].includes(root.dataset.orderProgress)) setOrderProgress();
});
