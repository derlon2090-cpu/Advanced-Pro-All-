import { bindingHeaders } from './device-bind-client.js';
import { parseDetailedDeviceInfo } from './device-info.js';
import { identifiedService } from './service-product.js';

export function describeDevice(order, nav = globalThis.navigator || {}) {
  const local = parseDetailedDeviceInfo(nav.userAgent, { ...nav.userAgentData, platform:nav.userAgentData?.platform, maxTouchPoints:nav.maxTouchPoints });
  const trusted = order.device_verified && order.trusted_device;
  let id = trusted?.fingerprintId;
  if (!trusted) {
    try {
      id = sessionStorage.getItem('ap_device_display');
      if (!/^[A-F0-9]{8}$/.test(id || '')) {
        id = crypto.randomUUID().slice(0,8).toUpperCase();
        sessionStorage.setItem('ap_device_display',id);
      }
    } catch { id = null; }
  }
  const name = trusted?.name && !/^(الجهاز الموثّق|جهازك الحالي)$/.test(trusted.name) ? trusted.name : local.deviceType;
  return {verified:Boolean(trusted), name, category:local.category, browser:trusted?.browser || local.browser, id:id || '—'};
}

export function subscriptionLabel(order) {
  if (['gemini','deepseek'].includes(identifiedService(order))) return 'على إيميلك - خاص';
  if (identifiedService(order) === 'crunchyroll') return 'ملف خاص';
  if (/على\s*(?:[اإ]ي?ميلك|بريدك)/i.test(order.product_name || '')) return 'على إيميلك - خاص';
  if (!order.account_mode) return 'اشتراك رقمي';
  return order.account_mode === 'private' ? 'خاص — مستخدم واحد' : 'مشترك — حتى 4 مقاعد';
}

const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
const date = value => value ? new Intl.DateTimeFormat('ar-SA-u-ca-gregory', { dateStyle:'medium', timeStyle:'short' }).format(new Date(value)) : '—';

export function mountCustomerSecurityLog(container, token, order) {
  if (!container || container.querySelector('.ap-security-log')) return;
  const activity = order.security_activity || {}, privateAccount = order.account_mode === 'private';
  const device = describeDevice(order);
  const box = document.createElement('details');
  box.className = 'ap-security-log';
  box.innerHTML = `<style>.ap-security-log{margin:0;padding:17px 19px;border:1px solid #ffffff1f;border-radius:18px;background:#07101dcc;color:#e2e8f0}.ap-security-log::before{content:"";position:absolute;inset:0 12% auto;height:1px;background:linear-gradient(90deg,transparent,#f97316aa,transparent)}.ap-security-log summary{cursor:pointer;color:#fdba74;font-weight:900}.ap-security-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:9px;margin-top:14px}.ap-security-grid div{padding:10px;border-radius:10px;background:#ffffff08}.ap-security-grid small{display:block;color:#94a3b8}.ap-private-password{display:grid;gap:9px;margin-top:13px;padding-top:13px;border-top:1px solid #ffffff18}.ap-private-password input{padding:11px;border:1px solid #ffffff24;border-radius:9px;color:#fff;background:#020617}.ap-private-password button{padding:10px;border:0;border-radius:9px;color:#fff;background:#ea580c;font-weight:900}.ap-private-password output{color:#86efac;font-size:.78rem}</style><summary>سجل أمان اشتراكي ▾</summary><div class="ap-security-grid"><div><small>نوع الاشتراك</small><strong>${esc(subscriptionLabel(order))}</strong></div><div><small>تاريخ التفعيل</small><strong>${esc(date(activity.activatedAt||order.activated_at||order.starts_at))}</strong></div><div><small>تاريخ الانتهاء</small><strong>${esc(date(activity.expiresAt||order.expires_at))}</strong></div><div><small>${device.verified?'الجهاز الموثّق':'الجهاز الحالي'}</small><strong>${esc(device.name)} · ${esc(device.browser)}</strong></div><div><small>فرصة نقل الجهاز</small><strong>${Number(activity.deviceTransferRemaining||0)}/1</strong></div><div><small>الدعوات الناجحة</small><strong>${Number(activity.successfulReferrals||0)}</strong></div>${activity.referralCoupon?`<div><small>كود الخصم</small><strong>${esc(activity.referralCoupon)}</strong></div>`:''}</div>${privateAccount?'<form class="ap-private-password"><strong>إدارة الحساب الخاص</strong><small>يمكنك تغيير كلمة المرور مباشرة دون قيود الحسابات المشتركة.</small><input name="password" type="password" minlength="10" maxlength="128" autocomplete="new-password" placeholder="10 أحرف على الأقل، تتضمن حروفًا وأرقامًا" required><input name="confirmation" type="password" minlength="10" maxlength="128" autocomplete="new-password" placeholder="تأكيد كلمة المرور الجديدة" required><button>حفظ كلمة المرور الجديدة</button><output></output></form>':''}`;
  if (order.password_change_allowed !== true) box.querySelector('.ap-private-password')?.remove();
  if (!order.security_activity) {
    for (const row of box.querySelectorAll('.ap-security-grid > div:nth-child(n+5)')) row.remove();
  }
  container.append(box);
  const form = box.querySelector('form');
  if (form) form.onsubmit = async event => {
    event.preventDefault();
    const button = form.querySelector('button'), output = form.querySelector('output');
    if (!button || !output) return;
    button.disabled = true;
    output.textContent = '';
    try { const headers=await bindingHeaders(token,{'content-type':'application/json'}),res=await fetch('/api/public/orders/update-private-password',{method:'POST',headers,body:JSON.stringify({token,password:form.password.value,confirmation:form.confirmation.value})}),data=await res.json().catch(()=>({})); if(!res.ok)throw new Error(data.message||'تعذر تحديث كلمة المرور.'); output.textContent='تم تغيير كلمة المرور وتحديث بيانات اشتراكك ✓ — جارٍ تحديث البيانات'; form.reset(); setTimeout(()=>location.reload(),900); }
    catch(error){output.textContent=error.message} finally{button.disabled=false}
  };
}
