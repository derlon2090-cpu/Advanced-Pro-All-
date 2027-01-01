import { logoutDeclarationVersion } from '../lib/logout-declaration.js';

const style = `<style>
.logout-pledge{grid-column:1/-1;min-width:0;border:1px solid #89512e;border-radius:14px;background:#1d1b20;color:#fff5ea;padding:14px 16px;text-align:right;font-size:14px;line-height:1.85}
.logout-pledge[hidden]{display:none!important}
.logout-pledge strong{display:flex;align-items:center;gap:9px;color:#ffae67;font-size:15px}
.logout-pledge strong::before{content:"";width:4px;height:17px;border-radius:3px;background:#ff8d3d}
.logout-pledge .pledge-warning{display:block;margin:6px 0 12px;color:#f6dec9}
.logout-pledge label{display:flex;align-items:flex-start;gap:10px;padding-top:12px;border-top:1px solid #593e2e;cursor:pointer;font-size:14px;font-weight:600;color:#f8fafc;line-height:1.85}
.logout-pledge label input[type=checkbox]{appearance:auto;flex:none;width:20px;height:20px;min-height:0;margin:3px 0 0;padding:0;accent-color:#ff8d3d;cursor:pointer}
.logout-pledge label input:focus-visible{outline:2px solid #ffae67;outline-offset:3px}
</style>`;

// Both the signed seat link and the two dynamic forms use this exact declaration.
export function withLogoutDeclaration(html, alwaysVisible = false) {
  const marker = '<!--logout-declaration-->';
  if (!html.includes(marker) || !html.includes('</head>')) throw new Error('Missing logout declaration slot');
  const declaration = `<div class="logout-pledge" id="logoutPledge"${alwaysVisible ? '' : ' hidden'}>
    <strong>إقرار تسجيل الخروج</strong>
    <span class="pledge-warning" id="logoutWarning">إذا تبيّن بعد مراجعة طلبك أنك غير مستحق للتعويض، فسيُلغى طلب التعويض وسيُحظر وصولك إلى هذا الطلب فقط.</span>
    <label><input type="checkbox" name="logout" value="${logoutDeclarationVersion}" aria-describedby="logoutWarning" required${alwaysVisible ? '' : ' disabled'}>
    <span>أؤكد أنني سجّلت الخروج من حساب كرانشي رول على الجهاز المذكور، وأن الصورة تخص هذا الطلب. وأُقرّ بأنني قرأت التنبيه أعلاه وفهمته.</span></label>
  </div>`;
  return html.replace('</head>', style + '</head>').replace(marker, () => declaration.replace(/\n\s*/g, ''));
}
