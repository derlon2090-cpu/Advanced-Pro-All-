import { requestHost } from './host-routing.js';

export const DEFAULT_MAINTENANCE_MESSAGE = 'نقوم حاليًا بتحديث أنظمة البوابة لضمان استجابة أسرع — ستعود للعمل خلال دقائق معدودة.';
export const portalDefinitions = Object.freeze({
  home: { host: 'advpro.app', label: 'البوابة الرئيسية', url: 'https://advpro.app' },
  anime: { host: 'anime.advpro.app', label: 'بوابة الأنمي', url: 'https://anime.advpro.app' },
  vault: { host: 'vault.advpro.app', label: 'خزنة الحسابات', url: 'https://vault.advpro.app' },
  office: { host: 'office.advpro.app', label: 'بوابة أوفيس', url: 'https://office.advpro.app' },
  gpt: { host: 'gpt.advpro.app', label: 'بوابة ChatGPT', url: 'https://gpt.advpro.app' },
  loyalty: { host: 'my.advpro.app', label: 'بوابة الولاء', url: 'https://my.advpro.app' },
  warranty: { host: 'warranty.advpro.app', label: 'بوابة الضمان والتعويض', url: 'https://warranty.advpro.app' },
});

export function portalFromRequest(request) {
  const host = requestHost(request);
  return Object.entries(portalDefinitions).find(([, definition]) => definition.host === host)?.[0] || 'home';
}
export const maintenanceAppliesTo = pathname => String(pathname || '').startsWith('/api/public/') && !String(pathname).includes('system-settings') && !String(pathname).includes('portal-status');
const cleanEntry = (entry = {}) => ({
  enabled: entry?.enabled === true,
  message: String(entry?.message || DEFAULT_MAINTENANCE_MESSAGE).trim().slice(0, 1000) || DEFAULT_MAINTENANCE_MESSAGE,
});
export function normalizeMaintenanceSettings(settings = {}) {
  const legacyEnabled = typeof settings.maintenance_enabled === 'boolean' ? settings.maintenance_enabled : Boolean(settings.banner_active);
  const legacyMessage = settings.maintenance_message || settings.banner_message || DEFAULT_MAINTENANCE_MESSAGE;
  const configured = settings.maintenance_config && typeof settings.maintenance_config === 'object' ? settings.maintenance_config : {};
  const portals = Object.fromEntries(Object.keys(portalDefinitions).map(key => [
    key, cleanEntry(configured[key] || { enabled: legacyEnabled, message: legacyMessage }),
  ]));
  return { enabled: Object.values(portals).some(entry => entry.enabled), message: legacyMessage, portals };
}
export function normalizeServiceNotices(settings = {}) {
  const configured = settings.service_notices && typeof settings.service_notices === 'object' ? settings.service_notices : {};
  const fallback = 'تحديث تقني جارٍ على خوادم الخدمة — قد يتأخر رمز التحقق دقيقتين، اشتراكك سارٍ ومضمون.';
  return {
    crunchyroll: cleanEntry(configured.crunchyroll || configured.anime || { enabled: false, message: fallback }),
    chatgpt: cleanEntry(configured.chatgpt || configured.gpt || { enabled: false, message: fallback }),
  };
}
const SETTINGS_CACHE_MS = 15_000;
let settingsCache = { expiresAt: 0, value: null, pending: null };
async function fetchOperationalSettings(fetchImpl) {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return { maintenance: normalizeMaintenanceSettings(), notices: normalizeServiceNotices() };
  const result = await fetchImpl(url + '/rest/v1/system_settings?select=*&singleton=eq.true&limit=1', {
    headers: { apikey: key, authorization: 'Bearer ' + key },
    signal: AbortSignal.timeout(2500),
  });
  if (!result.ok) return { maintenance: normalizeMaintenanceSettings(), notices: normalizeServiceNotices() };
  const [settings] = await result.json();
  return { maintenance: normalizeMaintenanceSettings(settings), notices: normalizeServiceNotices(settings) };
}
export async function getOperationalSettings(fetchImpl = fetch) {
  // Custom fetch functions are used by tests and callers that require a fresh
  // read. Normal portal traffic shares a short-lived read across warm requests.
  if (fetchImpl !== globalThis.fetch) return fetchOperationalSettings(fetchImpl);
  const now = Date.now();
  if (settingsCache.value && settingsCache.expiresAt > now) return settingsCache.value;
  if (!settingsCache.pending) {
    settingsCache.pending = fetchOperationalSettings(fetchImpl)
      .then(value => {
        settingsCache = { value, expiresAt: Date.now() + SETTINGS_CACHE_MS, pending: null };
        return value;
      })
      .catch(() => {
        const fallback = settingsCache.value || { maintenance: normalizeMaintenanceSettings(), notices: normalizeServiceNotices() };
        settingsCache = { value: fallback, expiresAt: Date.now() + SETTINGS_CACHE_MS, pending: null };
        return fallback;
      });
  }
  return settingsCache.pending;
}
export async function getMaintenanceMode(request, fetchImpl = fetch) {
  if (typeof request === 'function') { fetchImpl = request; request = { headers: { host:'advpro.app' } }; }
  const { maintenance } = await getOperationalSettings(fetchImpl);
  const portal = portalFromRequest(request);
  return { portal, ...maintenance.portals[portal], portals: maintenance.portals };
}
export async function blockForMaintenance(request, response, fetchImpl = fetch) {
  if (request?.status && typeof response === 'function') { fetchImpl=response; response=request; request={ headers:{ host:'advpro.app' } }; }
  const maintenance = await getMaintenanceMode(request, fetchImpl);
  if (!maintenance.enabled) return false;
  response.setHeader('Retry-After', '300');
  response.setHeader('Cache-Control', 'private, no-store');
  response.status(503).json({ code: 'PORTAL_MAINTENANCE', maintenance: true, portal: maintenance.portal, message: maintenance.message });
  return true;
}

export function maintenancePage({ portal, message, portals }) {
  const definition = portalDefinitions[portal];
  const themes = {
    home: { accent:'#EA580C', glow:'rgba(234,88,12,.16)', badge:'تحديث البوابة الرئيسية • advpro.app', reassurance:'أنظمة الطلبات والاشتراكات محفوظة بالكامل — ستعود البوابة الرئيسية خلال دقائق.', icon:'<path d="M4 19V9l8-5 8 5v10a1 1 0 0 1-1 1h-5v-6h-4v6H5a1 1 0 0 1-1-1Z"/>' },
    anime: { accent:'#F47521', glow:'rgba(234,88,12,.18)', badge:'تحديث خوادم الأنمي • anime.advpro.app', reassurance:'جاري تحديث مزامنة البث والموافقة التلقائية — اشتراكك سارٍ وستعود البوابة خلال دقائق.', icon:'<rect x="3" y="5" width="18" height="13" rx="2"/><path d="m10 9 5 2.5-5 2.5V9Zm-3 12h10"/>' },
    gpt: { accent:'#10A37F', glow:'rgba(16,163,127,.17)', badge:'تحديث بوابة ChatGPT • gpt.advpro.app', reassurance:'جاري تحديث نظام رموز التحقق الفورية 2FA — جلساتك واشتراكك محفوظة بالكامل.', icon:'<circle cx="12" cy="12" r="3"/><path d="M12 3v3m0 12v3M3 12h3m12 0h3M5.6 5.6l2.1 2.1m8.6 8.6 2.1 2.1m0-12.8-2.1 2.1m-8.6 8.6-2.1 2.1"/>' },
    loyalty: { accent:'#FFD166', glow:'rgba(255,190,70,.14)', reassurance:'رصيد نقاطك محفوظ أثناء الصيانة.', icon:'<path d="M3 9h18v4H3zM5 13v8h14v-8M12 9v12M12 9C2 9 5 1 9 4q2 1 3 5c1-4 4-7 6-5s1 5-6 5Z"/>' },
    warranty: { accent:'#F59E0B', glow:'rgba(245,158,11,.17)', badge:'تحديث مركز الضمان والتعويض • warranty.advpro.app', reassurance:'فترة ضمانك محفوظة وتُحتسب تلقائيًا دون أي نقص — سنعود فور انتهاء التحديث.', icon:'<path d="M12 3 5 6v5c0 4.6 3 7.5 7 10 4-2.5 7-5.4 7-10V6l-7-3Z"/><path d="m9 12 2 2 4-4"/>' },
  };
  const theme = ['vault','office'].includes(portal)
    ? { ...themes.home, badge:'تحديث ' + definition.label + ' • ' + definition.host, reassurance:'يمكنك استلام بيانات حسابك بعد انتهاء التحديث.' }
    : themes[portal] || themes.home;
  const links = Object.entries(portalDefinitions).filter(([key]) => key !== portal && !portals[key]?.enabled)
    .map(([, item]) => '<a href="' + item.url + '">' + item.label + '</a>').join('');
  const escaped = String(message).replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[character]));

  const badge = theme.badge || 'بوابة الولاء • my.advpro.app';
  return `<!doctype html>
<html lang="ar" dir="rtl" data-portal="${portal}" data-interval="30000">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#050A18"><title>صيانة ${definition.label} | أدفانسد برو</title>
<link rel="icon" href="/assets/bawaba-favicon.png">
<script defer src="/lib/maintenance-status.js"></script>
<style>
@font-face{font-family:Cairo;src:url(/assets/fonts/Cairo-Arabic.woff2) format("woff2");font-display:swap}
:root{--accent:${theme.accent};--glow:${theme.glow};color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;min-height:100svh;display:grid;place-items:center;padding:20px 14px;background:radial-gradient(ellipse at 50% 10%,var(--glow),transparent 60%),#050A18;color:#f8fafc;font:15px/1.85 Cairo,Tahoma,sans-serif}
main{width:min(480px,100%);min-width:0;padding:26px clamp(17px,5vw,34px);background:linear-gradient(150deg,#14233ee8,#0a1326f5);border:1px solid #ffffff20;border-radius:28px;box-shadow:0 32px 80px #0006;text-align:center}
header,.status,.safe,.refresh,a{display:flex;align-items:center;justify-content:center;gap:9px}
header{justify-content:space-between;font-weight:800;font-size:14px}
.status{font-size:12px;color:#ffe1a2;background:#ffc45010;padding:4px 12px;border:1px solid #ffc45038;border-radius:30px}
.status:before,a:before{content:"";width:7px;height:7px;background:#ffc450;border-radius:50%}
.medal{width:90px;aspect-ratio:1;display:grid;place-items:center;position:relative;margin:32px auto 21px;color:var(--accent);background:linear-gradient(145deg,var(--glow),#ffffff04);border:1px solid currentColor;border-radius:50%;box-shadow:0 0 44px var(--glow),inset 0 0 16px var(--glow)}
.medal:before{content:"";position:absolute;inset:-9px;border:1px dashed currentColor;border-radius:50%;opacity:.5}
svg{width:20px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round;flex:none}
.medal svg{width:44px}
small{color:#b6c5dd;font-size:12px}
h1{margin:6px 0;font-size:clamp(21px,5vw,26px);line-height:1.55}
p{margin:0;color:#cbd6e9;white-space:pre-wrap;overflow-wrap:anywhere}
.safe{font-size:13px;margin:18px 0;color:#b2f5db}
.refresh{min-height:48px;background:linear-gradient(115deg,color-mix(in srgb,var(--accent),white 35%),var(--accent));color:#061123;font-size:16px;font-weight:800;border:0;width:100%;font-family:inherit;cursor:pointer;border-radius:14px}
output{display:block;font-size:12px;color:#aabbd6;margin-top:8px}
nav{border-top:1px solid #ffffff17;margin-top:20px;padding-top:14px}
.links{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin-top:10px}
a{padding:9px 4px;min-height:44px;font-size:13px;color:#eef3ff;text-decoration:none;border-radius:12px;background:#ffffff05;border:1px solid #ffffff1a}
a:before{background:#54d7ab;flex:none}
a:hover,a:focus-visible{border-color:var(--accent)}
.refresh:hover{filter:brightness(1.1)}
@media(max-width:370px){.links{grid-template-columns:1fr}header{font-size:12px}}
</style></head>
<body><main>
<header>أدفانسد برو<span class="status">صيانة جارية</span></header>
<div class="medal"><svg aria-hidden="true" viewBox="0 0 24 24">${theme.icon}</svg></div>
<small>${badge}</small>
<h1>${definition.label} قيد الصيانة</h1>
<p>${escaped}</p>
<div class="safe"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 3 4 6v6q0 5 8 10 8-5 8-10V6Z M8 12l3 3 5-6"/></svg>${theme.reassurance}</div>
<button class="refresh" type="button"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M20 10a8 8 0 1 0-1 6M20 4v6h-6"/></svg>تحقق من عودة البوابة</button>
<output>نتحقق تلقائيًا كل 30 ثانية</output>
${links ? '<nav aria-label="البوابات المتاحة"><small>البوابات المتاحة الآن</small><div class="links">' + links + '</div></nav>' : ''}
</main></body></html>`;
}
