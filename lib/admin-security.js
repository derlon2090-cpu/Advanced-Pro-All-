import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { appendCookie, supabaseConfig } from './admin-auth.js';
import { parseDetailedDeviceInfo } from './device-info.js';
import { isAdminHost, requestHost } from './host-routing.js';

const cookieName = '__Host-ap_admin_browser';
const cookieAge = 400 * 24 * 60 * 60;
const bannedMessage = 'تم حظر هذا الجهاز نهائيًا بسبب تجاوز الحد الأقصى لمحاولات الدخول الخاطئة.';

export function adminSecurityDb(path, options = {}) {
  const { url } = supabaseConfig();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('Admin security database is not configured');
  return fetch(`${url}/rest/v1/${path}`, {
    ...options,
    headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    signal: options.signal || AbortSignal.timeout(5000),
  });
}

export async function adminSecurityRpc(name, body) {
  const result = await adminSecurityDb('rpc/' + name, { method: 'POST', body: JSON.stringify(body) });
  if (!result.ok) throw new Error('Admin security operation failed: ' + name);
  return result.status === 204 ? null : result.json();
}

const header = (request, key) => String(request.headers?.[key] || '');

function identifyBrowser(request, response, issueBrowser) {
  const key = process.env.ADMIN_BROWSER_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw new Error('Admin browser secret is not configured');
  const digest = value => createHmac('sha256', key).update(value).digest('hex');
  const cookie = header(request, 'cookie').split(';').map(value => value.trim())
    .find(value => value.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
  const match = /^([a-f0-9]{64})\.([a-f0-9]{64})$/.exec(cookie || '');
  let browser = match && timingSafeEqual(Buffer.from(match[2]), Buffer.from(digest('cookie:' + match[1]))) ? match[1] : null;
  if (!browser && issueBrowser) {
    browser = randomBytes(32).toString('hex');
    const signed = browser + '.' + digest('cookie:' + browser);
    appendCookie(response, `${cookieName}=${signed}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${cookieAge}`);
  }

  const address = (header(request, 'x-vercel-forwarded-for') || header(request, 'x-forwarded-for')).split(',')[0].trim();
  return { p_ip: isIP(address) ? address : null, p_device_hash: browser ? digest('browser:' + browser) : null };
}

export function rejectBannedAdmin(response, page = false) {
  if (!page) return response.status(403).json({ code: 'ADMIN_DEVICE_BANNED', message: bannedMessage, attemptsRemaining: 0 });
  return response.status(403).setHeader('Content-Type', 'text/html; charset=utf-8').send(
    '<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>قفل أمني | أدفانسد برو</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#260b12;color:#fff1f2;font-family:Tahoma,Arial,sans-serif}' +
    'main{margin:24px;padding:clamp(24px,6vw,48px);max-width:36rem;border:1px solid #fb7185;border-radius:20px;background:#4c0519;text-align:center}p{line-height:1.8}</style>' +
    '<main><h1>قفل أمني</h1><p>' + bannedMessage + '</p></main></html>',
  );
}

export function adminSecurityUnavailable(response) {
  return response.status(503).json({ message: 'تعذر التحقق الأمني مؤقتًا. حاول مرة أخرى بعد قليل.' });
}

export async function guardAdminRequest(request, response, { page = false, issueBrowser = false } = {}) {
  response.setHeader('Cache-Control', 'private, no-store');
  if (process.env.VERCEL_ENV === 'production' && !isAdminHost(requestHost(request))) {
    response.status(404).json({ message: 'Not Found' });
    return null;
  }
  try {
    const identity = identifyBrowser(request, response, issueBrowser);
    if (process.env.VERCEL_ENV === 'production' && !identity.p_ip) {
      adminSecurityUnavailable(response);
      return null;
    }
    if (await adminSecurityRpc('check_admin_login_block', identity)) {
      rejectBannedAdmin(response, page);
      return null;
    }
    return identity;
  } catch {
    adminSecurityUnavailable(response);
    return null;
  }
}

export function isCrossOriginAdminRequest(request) {
  const origin = header(request, 'origin');
  if (/^cross-site$/i.test(header(request, 'sec-fetch-site'))) return true;
  if (!origin) return false;
  try { return new URL(origin).hostname.toLowerCase() !== requestHost(request); }
  catch { return true; }
}

export function describeAdminLogin(request) {
  const userAgent = header(request, 'user-agent').slice(0, 500);
  const country = header(request, 'x-vercel-ip-country').toUpperCase();
  const { deviceType, browser } = parseDetailedDeviceInfo(userAgent);
  return { p_user_agent: userAgent, p_country: /^[A-Z]{2}$/.test(country) ? country : null, p_device: deviceType, p_browser: browser };
}

export async function sendAdminBanTelegram(identity, details, time) {
  const token = process.env.ADMIN_TELEGRAM_BOT_TOKEN;
  const chatId = process.env.ADMIN_TELEGRAM_CHAT_ID;
  if (!token || !chatId) return;
  const text = [
    'تنبيه أمني: حظر دائم بعد 3 محاولات دخول خاطئة',
    'الجهاز ' + details.p_device,
    'المتصفح ' + details.p_browser,
    'الدولة ' + (details.p_country || 'غير معروفة'),
    'IP ' + (identity.p_ip || 'غير متاح'),
    'وقت الحظر ' + new Date(time).toISOString(),
  ].join('\n');
  try {
    const result = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text }), signal: AbortSignal.timeout(2500),
    });
    if (!result.ok) console.error('Admin ban Telegram request failed', result.status);
  } catch {
    console.error('Admin ban Telegram request could not be delivered');
  }
}
