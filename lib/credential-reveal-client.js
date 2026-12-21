import { bindingHeaders, saveBindAnchor } from './device-bind-client.js';
import { collectDeviceDna } from './device-dna.js';

const normalizeLast4 = value => String(value || '')
  .replace(/[٠-٩۰-۹]/g, digit => String(digit.charCodeAt(0) % 16))
  .replace(/\D/g, '').slice(0, 4);

const ensureStyles = () => {
  if (document.getElementById('credential-reveal-style')) return;
  const style = document.createElement('style');
  style.id = 'credential-reveal-style';
  style.textContent = `.credential-unlock{display:grid;gap:12px;padding:18px;border:1px solid #fb923c66;border-radius:16px;background:linear-gradient(145deg,#9a34122b,#0b1830);text-align:right}.credential-unlock strong{color:#fff7ed;font-size:1rem}.credential-unlock p,.credential-unlock small{margin:0;color:#cbd5e1;line-height:1.75}.credential-unlock-form{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px}.credential-unlock-form label{grid-column:1/-1;color:#fdba74;font-size:.85rem;font-weight:800}.credential-unlock-form input{min-width:0;padding:12px;border:1px solid #94a3b866;border-radius:11px;background:#071426;color:#fff;font:900 1.25rem/1 Tahoma,Arial;letter-spacing:.5em;text-align:center}.credential-unlock-form button{min-height:46px;padding:10px 16px;border:1px solid #fb923c;border-radius:11px;background:#c2410c;color:#fff;font:800 .84rem Tahoma,Arial;cursor:pointer}.credential-unlock-status{grid-column:1/-1;min-height:1.4em;color:#fda4af!important}.credential-countdown{display:block;margin-bottom:10px;padding:8px 10px;border-radius:10px;background:#064e3b55;color:#bbf7d0!important;text-align:center;font-weight:800}@media(max-width:540px){.credential-unlock-form{grid-template-columns:1fr}.credential-unlock-form>*{grid-column:1}}`;
  document.head.appendChild(style);
};

export function mountCredentialReveal({ gate, fields, token, onReveal, onHide, onValueChange, requestHeaders = {}, deviceProof = collectDeviceDna }) {
  ensureStyles();
  const form = gate?.querySelector('[data-credential-unlock]');
  const input = gate?.querySelector('[data-phone-last4]');
  const status = gate?.querySelector('[data-credential-status]');
  const timer = gate?.querySelector('[data-credential-timer]');
  const submit = form?.querySelector('button[type="submit"]');
  const consent = form?.querySelector('[data-vault-consent]');
  const passwordConsent = form?.querySelector('[data-vault-password-consent]');
  if (!gate || !fields || !form || !input || !status || !timer || !submit) return () => {};
  let interval = null, timeout = null, activeCredentials = null, listenersActive = false, revealed = false, initialized = false;
  const defaultSubmitText = submit.textContent;
  const updateSubmit = () => { submit.disabled = input.disabled || normalizeLast4(input.value).length !== 4 || (consent && !consent.checked) || (passwordConsent && !passwordConsent.checked); };
  const onVisibilityChange = () => { if (document.hidden === true && !fields.querySelector('[data-otp-panel]')) conceal(); };
  const onPageHide = () => conceal();
  const addLockListeners = () => {
    if (listenersActive) return;
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', onPageHide);
    listenersActive = true;
  };
  const removeLockListeners = () => {
    if (!listenersActive) return;
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('pagehide', onPageHide);
    listenersActive = false;
  };
  const conceal = () => {
    if (interval !== null) clearInterval(interval);
    if (timeout !== null) clearTimeout(timeout);
    interval = timeout = null;
    removeLockListeners();
    const shouldNotify = revealed || !initialized;
    if (activeCredentials && typeof activeCredentials === 'object') {
      for (const key of ['account_email', 'account_password', 'profile_name', 'profile_pin']) {
        try { if (key in activeCredentials) activeCredentials[key] = null; } catch {}
      }
    }
    activeCredentials = null;
    revealed = false;
    fields.hidden = true;
    gate.hidden = false;
    timer.textContent = '';
    const countdown = fields.querySelector('[data-credential-countdown]');
    if (countdown) countdown.textContent = '';
    input.value = '';
    onValueChange?.('');
    input.disabled = false;
    status.textContent = '';
    submit.textContent = defaultSubmitText;
    if (consent) consent.checked = false;
    if (passwordConsent) passwordConsent.checked = false;
    updateSubmit();
    initialized = true;
    if (shouldNotify) onHide?.();
  };
  const revealForMinute = credentials => {
    activeCredentials = credentials;
    revealed = true;
    onReveal(credentials);
    gate.hidden = true;
    fields.hidden = false;
    addLockListeners();
    const remaining = Math.max(1, Number(credentials.expiresIn) || 60);
    const visibleFor = remaining * 1000;
    const hideAt = Date.now() + visibleFor;
    const label = fields.querySelector('[data-credential-countdown]');
    const progress = fields.querySelector('[data-vault-progress]');
    progress?.style.setProperty('--vault-duration', visibleFor + 'ms');
    const draw = () => {
      const left = Math.max(0, hideAt - Date.now());
      if (label) label.textContent = 'تختفي البيانات تلقائيًا خلال ' + Math.ceil(left / 1000) + ' ثانية';
      progress?.style.setProperty('--vault-left', (100 * left / visibleFor) + '%');
    };
    draw(); interval = setInterval(draw, 1000); timeout = setTimeout(conceal, visibleFor);
  };
  input.oninput = () => { input.value = normalizeLast4(input.value); status.textContent = ''; updateSubmit(); onValueChange?.(input.value); };
  if (consent) consent.onchange = updateSubmit;
  if (passwordConsent) passwordConsent.onchange = updateSubmit;
  updateSubmit();
  form.onsubmit = async event => {
    event.preventDefault();
    const phoneLast4 = normalizeLast4(input.value);
    if (!/^[0-9]{4}$/.test(phoneLast4) || (consent && !consent.checked) || (passwordConsent && !passwordConsent.checked)) { status.textContent = passwordConsent ? 'أدخل 4 أرقام وأكّد الإقرارين.' : 'أدخل 4 أرقام وأكّد الإقرار.'; input.focus(); return; }
    submit.disabled = input.disabled = true;
    status.textContent = 'جارٍ التحقق الآمن…';
    try {
      const headers = await bindingHeaders(token, { 'content-type':'application/json', ...requestHeaders });
      const response = await fetch('/api/public/track?_route=vault-reveal&token=' + encodeURIComponent(token), {
        method:'POST', headers, body:JSON.stringify({ ...(await deviceProof()), phoneLast4, consent_version:Number(consent?.dataset?.version)||undefined, consent_text_hash:consent?.dataset?.hash, accepted: consent ? consent.checked : undefined }),
      });
      const newAnchor=response.headers?.get?.('x-device-bind-anchor');
      if (newAnchor) await saveBindAnchor(token,newAnchor);
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        if (consent && data.status==='consent_required' && data.otp_consent) {
          const policy=data.otp_consent;
          consent.checked=false;
          consent.nextElementSibling.textContent=policy.consent_text;
          consent.dataset.version=policy.consent_version;
          consent.dataset.hash=policy.consent_text_hash;
          status.textContent='تم تحديث الإقرار. اقرأ النص ووافق عليه ثم اضغط فتح الخزنة.';
          consent.focus();
          return;
        }
        const remaining = Number(data.attemptsRemaining);
        status.textContent = (data.message || 'تعذر التحقق.') + (remaining > 0 ? ` تبقّت ${remaining} محاولة.` : '');
        if (data.code === 'PHONE_LAST4_LOCKED') input.disabled = submit.disabled = true;
        else { input.value = ''; onValueChange?.(''); input.focus(); }
        return;
      }
      if (!data.account_email || (data.auth_mode!=='otp' && !data.account_password)) throw new Error('بيانات الدخول غير جاهزة بعد.');
      input.value = '';
      onValueChange?.('');
      status.textContent = '';
      revealForMinute(data);
    } catch (error) { status.textContent = error.message || 'تعذر عرض بيانات الدخول.'; }
    finally {
      if (!status.textContent.includes('قفل التحقق')) { input.disabled = false; updateSubmit(); }
    }
  };
  conceal();
  onValueChange?.(input.value);
  return () => { conceal(); form.onsubmit = null; input.oninput = null; if (consent) consent.onchange = null; };
}
