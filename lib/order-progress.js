import { expiryError } from './subscription-renewal-client.js';
import { collectDeviceDna } from './device-dna.js';
import { getBindAnchor, saveBindAnchor } from './device-bind-client.js';
import { officialHosts } from './host-routing.js';
import { isInAppBrowser, chromeIntentUrl } from './in-app-browser.js';

const root = document.documentElement;
const progressCard = () => document.getElementById('orderProgress');
const field = selector => progressCard()?.querySelector?.(selector);
const embedded = isInAppBrowser(navigator.userAgent) && ['advpro.app', 'anime.advpro.app'].includes(location.hostname);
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
const preparedOrderPrefix = 'ap_prepared_order:';

async function prepareOrderDetails(token, proof) {
  const anchor = await getBindAnchor(token);
  const headers = anchor ? { 'x-device-bind-anchor': anchor } : { 'x-order-details-proof': proof };
  const { response, data } = await json('/api/public/track?token=' + encodeURIComponent(token), {
    cache: 'no-store', headers,
  });
  if (!response.ok || !data.order?.device_verified) throw expiryError(data, 'تعذر تجهيز تفاصيل الطلب بعد التحقق من الجهاز.');
  if (data.order.account_password || data.order.profile_pin) throw new Error('تعذر تجهيز تفاصيل الطلب بأمان.');
  const logs = await json('/api/public/track/' + encodeURIComponent(token) + '/session-logs', {
    cache: 'no-store', headers: anchor ? { 'x-device-bind-anchor': anchor } : { 'x-order-details-proof': proof },
  });
  if (!logs.response.ok || !Array.isArray(logs.data.events)) throw expiryError(logs.data, 'تعذر تجهيز سجل الجلسة. أعد المحاولة.');
  try {
    sessionStorage.setItem(preparedOrderPrefix + token, JSON.stringify({
      createdAt: Date.now(), payload: data, sessionEvents: logs.data.events.slice(0, 3),
    }));
  } catch { throw new Error('تعذر تجهيز صفحة الطلب في هذا المتصفح. حاول مجددًا.'); }
}

export function consumePreparedOrder(token) {
  const key = preparedOrderPrefix + token;
  let saved;
  try { saved = sessionStorage.getItem(key); sessionStorage.removeItem(key); } catch { return null; }
  if (!saved) return null;
  try {
    const prepared = JSON.parse(saved);
    return Date.now() - prepared.createdAt < 30000 && prepared.payload?.order?.device_verified === true
      && Array.isArray(prepared.sessionEvents) ? prepared : null;
  } catch { return null; }
}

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
    const status = field('[data-copy-portal-status]');
    if (!status) return;
    try {
      await navigator.clipboard.writeText(url.href);
      field('[data-copy-portal]').textContent = 'تم نسخ الرابط';
      status.textContent = 'تم نسخ الرابط';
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
  const intent = chromeIntentUrl(location.href);
  const chrome = field('[data-open-chrome]');
  if (chrome && /Android/i.test(navigator.userAgent) && intent) {
    chrome.hidden = false;
    chrome.addEventListener('click', () => {
      location.href = intent;
      setTimeout(() => {
        if (!document.hidden) field('[data-copy-portal-status]').textContent = 'إذا لم يُفتح Chrome، انسخ الرابط بالزر أعلاه.';
      }, 1200);
    });
  }
}

export async function fetchOrderRequest(url, options) {
  try { return await fetch(url, { ...options, signal: options?.signal || AbortSignal.timeout(20000) }); }
  catch (error) { if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new Error('استغرق تحميل الطلب وقتًا أطول من المعتاد. حاول مجددًا.'); throw error; }
}

async function json(url, options) {
  const response = await fetchOrderRequest(url, options);
  const data = await response.json().catch(() => ({}));
  const ref = response.headers?.get?.('x-request-id')?.slice(0,8);
  if (ref && response.status >= 500) data.message = (data.message || 'تعذر إكمال الطلب.') + ' (ref ' + ref + ')';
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
  const currentDevice = field('[data-current-device]');
  const compare = field('[data-device-compare]');
  const support = field('[data-mismatch-support]');
  const detail = field('[data-mismatch-detail]');
  const other = field('[data-verification-other]');
  if (!title || !detail || !other) throw new Error(data.message || 'تعذر توثيق هذا الجهاز. افتح الطلب من المتصفح الموثّق.');
  title.textContent = data.locked ? 'تم إيقاف الوصول لحماية الاشتراك' : 'هذا الطلب مرتبط بجهاز موثّق آخر';
  if (device) {
    device.textContent = data.code === 'DEVICE_MISMATCH' ? data.trustedDeviceSummary || data.verified_device?.device || 'جهاز موثّق' : '';
  }
  if (browser) browser.textContent = !data.trustedDeviceSummary && data.code === 'DEVICE_MISMATCH' ? data.verified_device?.browser || '' : '';
  if (currentDevice) currentDevice.textContent = data.currentDeviceSummary || dna.deviceName || 'الجهاز الحالي';
  compare?.toggleAttribute('hidden', data.code !== 'DEVICE_MISMATCH');
  if (support) support.href = 'https://wa.me/?text=' + encodeURIComponent('مرحبًا، أطلب مراجعة الدخول للطلب' + (data.orderRef ? ' #' + data.orderRef : '') + ' في بوابة أدفانسد برو.');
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
  const digits = [...(form?.querySelectorAll?.('[data-transfer-digit]') || [])];
  const recover = data.code === 'DEVICE_MISMATCH' && data.canRecover === true;
  const currentStatus = field('[data-current-status]');
  if (currentStatus) currentStatus.textContent = recover ? 'بانتظار التحقق' : 'غير مطابق ✕';
  form?.querySelector?.('.transfer-badge')?.toggleAttribute?.('hidden', recover || data.code !== 'DEVICE_MISMATCH');
  detail.parentElement?.querySelector('.issue-explanation')?.remove();
  const canTransfer = data.code === 'DEVICE_MISMATCH' && !recover && (data.canTransfer === true || data.can_reset_device === true) && form && input && submit && label && status;
  const canClaim = (recover || data.code === 'FIRST_BIND_PHONE_REQUIRED') && form && input && submit && label && status;
  const transferExhausted = data.code === 'DEVICE_MISMATCH' && Number(data.resets_used) >= Number(data.resets_limit);
  if (canTransfer) detail.textContent = 'يمكنك نقل التوثيق إلى هذا الجهاز بعد تأكيد آخر 4 أرقام من جوالك المسجل في سلة.';
  const transferUsed = data.code === 'DEVICE_MISMATCH' && !canTransfer && !recover;
  if (used && transferUsed) used.textContent = transferExhausted ? 'فرصة النقل مستنفدة (1 / 1). لا يمكن عرض بيانات الطلب من هذا الجهاز.' : 'نقل الجهاز غير متاح حاليًا لهذا الطلب. لا يمكن عرض بياناته من هذا الجهاز.';
  used?.toggleAttribute('hidden', !transferUsed);
  confirmationRow?.toggleAttribute('hidden', !canTransfer);
  if (confirmation) confirmation.required = Boolean(canTransfer);
  other.hidden = false;
  if (confirmation) confirmation.checked = false;
  if (recover && canClaim) {
    title.textContent = 'أعد توثيق المتصفح';
    detail.textContent = 'النظام والمتصفح متطابقان، لكن توثيق الجهاز غير متاح. تأكد أنك لا تستخدم التصفح الخفي، ثم أكّد ملكية الطلب.';
    form.querySelector('p').textContent = 'أدخل آخر 4 أرقام من جوال سلة لاستعادة التوثيق دون استهلاك فرصة النقل.';
    submit.textContent = 'تأكيد الملكية واستعادة التوثيق';
  } else if (canClaim) {
    title.textContent = 'تحقق من رقم جوالك لتوثيق هذا الجهاز';
    detail.textContent = 'أدخل آخر 4 أرقام من رقم الجوال المسجل في الطلب.';
    const explanation = form.querySelector('p');
    if (explanation) explanation.textContent = 'سيصبح هذا المتصفح هو الجهاز الموثق لهذا الطلب بعد تأكيد رقم الجوال.';
    submit.textContent = 'تأكيد وتوثيق جهازي ←';
  } else {
    const explanation = form?.querySelector('p');
    if (explanation) explanation.textContent = 'سيصبح هذا المتصفح هو الموثّق لهذا الطلب في جميع البوابات. تبقّت لك فرصة نقل واحدة (1 / 1).';
    if (submit) submit.textContent = 'نقل الجهاز الآن';
  }
  if (!recover && data.explanation && data.code === 'DEVICE_MISMATCH') {
    title.textContent = data.explanation.title || title.textContent;
    const note = detail.parentElement?.querySelector('.issue-explanation') || document.createElement('span');
    note.className = 'issue-explanation';
    note.textContent = data.explanation.message || '';
    if (!note.isConnected) detail.after(note);
  }
  detail.hidden = false;
  form?.toggleAttribute('hidden', !(canTransfer || canClaim));
  setOrderProgress('mismatch');
  let iso;
  if (data.code==='DEVICE_MISMATCH' && ['advpro.app','anime.advpro.app','localhost'].includes(globalThis.location?.hostname)) {
    iso=document.createElement('iso-help');
    other.parentElement.after(iso);
    import('./iso-bar.js').then(({mountIso})=>{
      if(iso.isConnected) mountIso(iso,{token,inlineHelp:true,local:true,number:data.orderRef,anime:location.hostname==='anime.advpro.app',
        state:()=>recover?'device_mismatch_can_rebind':canTransfer && !form.hidden?'device_mismatch_transfer_available':'device_mismatch_transfer_exhausted',
        rebind:()=>{form.scrollIntoView({block:'center'});(digits[0]||input).focus()}
      });
    });
  }
  (canTransfer || canClaim ? digits[0] || input : other).focus({ preventScroll: true });
  return new Promise(resolve => {
    const finish = result => {
      iso?.remove();
      other.onclick = null;
      if (form) form.onsubmit = null;
      resolve(result);
    };
    other.onclick = () => finish(null);
    if (!canTransfer && !canClaim) return;
    input.value = '';
    digits.forEach(digit => { digit.value = ''; digit.disabled = false; });
    const normalizeDigits = value => String(value || '').replace(/[٠-٩]/g, digit => String(digit.charCodeAt(0) - 1632)).replace(/[۰-۹]/g, digit => String(digit.charCodeAt(0) - 1776)).replace(/\D/g, '').slice(0, 4);
    const syncDigits = () => { input.value = digits.map(digit => normalizeDigits(digit.value)).join('').slice(0, 4); return input.value; };
    const maybeSubmit = () => { if (input.value.length !== 4 || submit.disabled) return; if (canTransfer) { if (confirmation?.checked) return; status.textContent = 'أكّد استهلاك فرصة النقل للمتابعة.'; confirmation?.focus({ preventScroll:true }); return; } form.requestSubmit?.(); };
    const fillDigits = value => { const clean = normalizeDigits(value); digits.forEach((digit, index) => { digit.value = clean[index] || ''; }); syncDigits(); digits[Math.min(clean.length, 3)]?.focus({ preventScroll: true }); maybeSubmit(); };
    digits.forEach((digit, index) => {
      digit.oninput = () => { const clean = normalizeDigits(digit.value); if (clean.length > 1) return fillDigits(clean); digit.value = clean; syncDigits(); if (clean && index < 3) digits[index + 1].focus({ preventScroll: true }); maybeSubmit(); };
      digit.onkeydown = event => { if (event.key === 'Backspace' && !digit.value && index > 0) digits[index - 1].focus({ preventScroll: true }); };
      digit.onpaste = event => { event.preventDefault(); fillDigits(event.clipboardData?.getData('text') || ''); };
    });
    if (confirmation) confirmation.onchange = () => { if (confirmation.checked) status.textContent = ''; };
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
      submit.textContent = canClaim ? 'جارٍ التحقق…' : '⟳ جاري التحقق ونقل التوثيق...';
      status.textContent = '';
      try {
        const proof = digits.length ? syncDigits() : input.value.trim();
        if (!/^[0-9]{4}$/.test(proof)) throw new Error('أدخل آخر 4 أرقام من رقم الجوال المسجل في سلة.');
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
        if (result.response.status === 429 || result.data.code === 'DEVICE_RESET_RATE_LIMITED') {
          submit.disabled = true;
          status.textContent = 'تم تفعيل التهدئة المؤقتة لكثرة المحاولات. حاول لاحقًا.';
          return;
        }
        if (result.data.code === 'DEVICE_RESET_OWNERSHIP' || result.data.code === 'PHONE_LAST4_INVALID') {
          status.textContent = 'الأرقام غير مطابقة. استخدم آخر 4 أرقام من جوالك المسجل في فاتورة سلة.' + (Number.isInteger(result.data.attemptsRemaining) ? ' المحاولات المتبقية: ' + result.data.attemptsRemaining : '');
          digits.forEach(digit => { digit.value = ''; }); input.value = ''; digits[0]?.focus({ preventScroll: true });
          return;
        }
        if (!result.response.ok || !result.data.allowed) throw new Error(result.data.message || 'تعذر توثيق الجهاز.');
        finish(result.data);
      } catch (error) {
        status.textContent = error.message;
      } finally {
        other.disabled = false;
        submit.textContent = recover ? 'تأكيد الملكية واستعادة التوثيق' : canClaim ? 'تأكيد وتوثيق جهازي ←' : 'نقل الجهاز الآن';
        if (!status.textContent.includes('قفل التحقق') && !status.textContent.includes('التهدئة المؤقتة')) submit.disabled = false;
      }
    };
  });
}

export async function verifyOrderDevice({ token, onOtherOrder, onMismatch, handoff = false, keepLookupCard = false, phoneLast4 = '' }) {
  if (embedded) return false;
  const pill = field('[data-verification-device]');
  if (pill) pill.hidden = true;
  if (!keepLookupCard) setOrderProgress('verify');
  let dnaTimeout;
  const dna = await Promise.race([
    collectDeviceDna(),
    new Promise((_, reject) => { dnaTimeout = setTimeout(() => reject(new Error('تعذر إكمال فحص الجهاز في الوقت المحدد. حاول مجددًا.')), 12000); }),
  ]).finally(() => clearTimeout(dnaTimeout));
  const { response, data } = await submitVerification(token, dna, handoff, phoneLast4);
  let verified = response.ok && data.allowed ? data : null;
  if (!verified) {
    if (response.status !== 403) throw expiryError(data, 'تعذر التحقق من الجهاز.');
    if (data.code === 'DEVICE_MISMATCH' && !data.canRecover && data.can_reset_device !== true) onMismatch?.(data);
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

export async function openOrderDetails({ token, destination, onOtherOrder, onDeviceVerified, onVerified, onOpenHere, previewOnly = false, generalDetails = false }) {
  const url = new URL(destination, location.origin);
  const customerHosts = [...lookupHosts.values()];
  if (!/^[a-zA-Z0-9_-]{16,256}$/.test(token || '') || url.pathname.split('/').filter(Boolean).at(-1) !== token
    || (url.origin !== location.origin && (url.protocol !== 'https:' || !customerHosts.includes(url.host)))) {
    throw new Error('تعذر تجهيز رابط الطلب. حاول مجددًا.');
  }
  if (generalDetails && onVerified) {
    const verified = await verifyOrderDevice({ token, onOtherOrder, handoff: true, keepLookupCard: true });
    if (!verified) return false;
    try {
      const lookupNumber = sessionStorage.getItem('ap_order_number:' + token);
      if (lookupNumber && /^[0-9]{1,30}$/.test(lookupNumber))
        sessionStorage.setItem('ap_order_number:' + verified.token, lookupNumber);
    } catch {}
    onDeviceVerified?.();
    await prepareOrderDetails(verified.token, verified.proof);
    await onVerified();
    location.assign('/' + encodeURIComponent(verified.token));
    return true;
  }
  if (generalDetails) {
    location.assign('/' + encodeURIComponent(token) + '?view=summary');
    return true;
  }
  if (previewOnly) {
    url.searchParams.set('preview', '1');
    location.assign(url);
    return true;
  }
  const verified = await verifyOrderDevice({ token, onOtherOrder, handoff: true, keepLookupCard: Boolean(onVerified) });
  if (!verified) return false;
  onDeviceVerified?.();
  const proof = verified.proof;
  const openHere = url.origin === location.origin && onOpenHere;
  url.pathname = openHere
    ? url.pathname.replace(/[^/]+\/?$/, encodeURIComponent(verified.token))
    : '/' + encodeURIComponent(verified.token);
  if (onVerified) {
    await onVerified();
    await new Promise(resolve => setTimeout(resolve, 180));
  }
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
  if (!data.order) return null;
  if (data.order.device_verified) {
    if (!bindAnchor) return null;
    await saveBindAnchor(token, bindAnchor);
  }
  return data;
}

export async function revealVerified(loadDetails) {
  setOrderProgress('details');
  return loadDetails();
}

export async function confirmOrderOpened() {
  if (embedded || !progressCard() || !root.dataset.orderProgress) return;
  setOrderProgress();
}

window.addEventListener('pageshow', event => {
  if (event.persisted && ['details', 'done'].includes(root.dataset.orderProgress)) setOrderProgress();
});
