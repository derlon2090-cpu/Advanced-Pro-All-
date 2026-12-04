import { requestHost } from './host-routing.js';

export const DEFAULT_MAINTENANCE_MESSAGE = 'نقوم حاليًا بتحديث أنظمة البوابة لضمان استجابة أسرع — ستعود للعمل خلال دقائق معدودة.';
export const portalDefinitions = Object.freeze({
  home: { host: 'advpro.app', label: 'البوابة الرئيسية', url: 'https://advpro.app' },
  anime: { host: 'anime.advpro.app', label: 'بوابة الأنمي', url: 'https://anime.advpro.app' },
  gpt: { host: 'gpt.advpro.app', label: 'بوابة ChatGPT', url: 'https://gpt.advpro.app' },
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
    warranty: { accent:'#F59E0B', glow:'rgba(245,158,11,.17)', badge:'تحديث مركز الضمان والتعويض • warranty.advpro.app', reassurance:'فترة ضمانك محفوظة وتُحتسب تلقائيًا دون أي نقص — سنعود فور انتهاء التحديث.', icon:'<path d="M12 3 5 6v5c0 4.6 3 7.5 7 10 4-2.5 7-5.4 7-10V6l-7-3Z"/><path d="m9 12 2 2 4-4"/>' },
  };
  const theme = themes[portal] || themes.home;
  const links = Object.entries(portalDefinitions).filter(([key]) => key !== portal && !portals[key]?.enabled)
    .map(([, item]) => '<a href="' + item.url + '">' + item.label + ' ←</a>').join('');
  const escaped = String(message).replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[character]));
  return '<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#050A18"><title>تحديث مجدول | أدفانسد برو</title><style>' +
    ':root{--accent:' + theme.accent + ';--glow:' + theme.glow + '}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:20px;background:radial-gradient(circle at 50% 12%,var(--glow),transparent 34rem),#050A18;color:#f8fafc;font-family:Tahoma,Arial,sans-serif}.card{width:min(480px,100%);padding:32px 24px;border:1px solid color-mix(in srgb,var(--accent) 35%,transparent);border-radius:22px;background:rgba(15,23,42,.72);backdrop-filter:blur(18px);box-shadow:0 28px 90px #0008;text-align:center}.brand{font-weight:900}.brand b{color:var(--accent)}.pill{display:inline-flex;align-items:center;gap:8px;margin:18px 0;padding:8px 12px;border:1px solid color-mix(in srgb,var(--accent) 38%,transparent);border-radius:999px;background:color-mix(in srgb,var(--accent) 14%,transparent);color:#f8fafc;font-size:12px;font-weight:800}.dot{width:8px;height:8px;border-radius:50%;background:var(--accent);box-shadow:0 0 0 0 var(--accent);animation:pulse 2s infinite}.icon{position:relative;display:grid;place-items:center;width:64px;height:64px;margin:4px auto 18px;border:1px solid color-mix(in srgb,var(--accent) 40%,transparent);border-radius:50%;color:var(--accent);background:#fff1}.icon:before{content:"";position:absolute;inset:-5px;border:1px dashed var(--accent);border-radius:50%;opacity:.65;animation:spin 8s linear infinite}.icon svg{width:30px;fill:none;stroke:currentColor;stroke-width:1.75;stroke-linecap:round;stroke-linejoin:round}h1{margin:0 0 14px;font-size:22px}.message{margin:0;padding:14px 16px;border-radius:14px;background:#ffffff08;color:#cbd5e1;font-size:14.5px;line-height:1.9}.safe{margin:16px 0;padding:11px;border:1px solid color-mix(in srgb,var(--accent) 35%,transparent);border-radius:12px;background:color-mix(in srgb,var(--accent) 9%,transparent);color:#e2e8f0;font-size:13px;line-height:1.7}.links{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:9px;margin-top:16px}.links a{padding:10px 8px;border:1px solid #64748b55;border-radius:10px;background:#ffffff08;color:#e2e8f0;text-decoration:none;font-size:12px}.refresh{width:100%;height:46px;margin-top:16px;border:0;border-radius:11px;background:var(--accent);color:white;font:inherit;font-weight:900;cursor:pointer}@keyframes pulse{70%{box-shadow:0 0 0 9px transparent}}@keyframes spin{to{transform:rotate(360deg)}}@media(max-width:420px){body{padding:12px}.card{padding:26px 17px}.links{grid-template-columns:1fr}}' +
    '</style><main class="card"><div class="brand">بوابة أدفانسد برو <b>| Advanced Pro</b></div><div class="pill"><i class="dot"></i>' + theme.badge + '</div><div class="icon"><svg viewBox="0 0 24 24">' + theme.icon + '</svg></div><h1>نُجري تحسينات سريعة على ' + definition.label + '</h1><p class="message">' + escaped + '</p><div class="safe">✓ ' + theme.reassurance + '</div>' +
    (links ? '<section><small>بوابات أخرى تعمل الآن</small><div class="links">' + links + '</div></section>' : '') +
    '<button class="refresh" onclick="location.reload()">تحقق من عودة البوابة الآن ↻</button></main><script>const portal="' + portal + '";setInterval(async()=>{try{const response=await fetch("/api/public/portal-status",{cache:"no-store"});const data=await response.json();if(data.portals?.[portal]?.enabled===false)location.reload()}catch{}},30000);</script></html>';
}
