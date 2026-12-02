import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { appendCookie, supabaseConfig } from './admin-auth.js';
import { parseDetailedDeviceInfo } from './device-info.js';
import { isAdminHost, requestHost } from './host-routing.js';
import { setHtmlSecurityHeaders } from './security-headers.js';

const cookieName = 'admin_trusted_device';
const cookieAge = 365 * 24 * 60 * 60;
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

async function matchesOwnerPlatform(identity) {
  if (!identity.p_is_windows || !identity.p_platform_hash) return false;
  const params = new URLSearchParams({ select: 'platform_hash', singleton: 'eq.true', limit: '1' });
  const result = await adminSecurityDb('admin_trusted_devices?' + params);
  if (!result.ok) return false;
  const [owner] = await result.json();
  return owner?.platform_hash === identity.p_platform_hash;
}

const header = (request, key) => String(request.headers?.[key] || '');

function identifyBrowser(request, response, issueBrowser) {
  const key = process.env.DEVICE_BINDING_SECRET;
  if (!key) throw new Error('DEVICE_BINDING_SECRET is not configured');
  const digest = value => createHmac('sha256', key).update(value).digest('hex');
  const cookie = header(request, 'cookie').split(';').map(value => value.trim())
    .find(value => value.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
  const match = /^([a-f0-9]{64})\.([a-f0-9]{64})$/.exec(cookie || '');
  let browser = match && timingSafeEqual(Buffer.from(match[2]), Buffer.from(digest('cookie:' + match[1]))) ? match[1] : null;
  if (!browser && issueBrowser) {
    browser = randomBytes(32).toString('hex');
    const signed = browser + '.' + digest('cookie:' + browser);
    appendCookie(response, `${cookieName}=${signed}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${cookieAge}`);
  }

  const address = (header(request, 'x-vercel-forwarded-for') || header(request, 'x-forwarded-for')).split(',')[0].trim();
  const userAgent=header(request,'user-agent'),details=parseDetailedDeviceInfo(userAgent),isWindows=/Windows/i.test(userAgent);
  return { p_ip: isIP(address) ? address : null, p_device_hash: browser ? digest('browser:' + browser) : null,
    p_platform_hash:digest(`platform:${isWindows?'windows':'other'}:${details.browser||'unknown'}`),p_is_windows:isWindows };
}

const stealthPage='<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>404: NOT_FOUND</title><style>body{margin:0;background:#fff;color:#000;font:14px Arial,sans-serif}main{max-width:680px;margin:80px auto;padding:0 24px}h1{font-size:24px;font-weight:500}code{display:block;margin-top:20px;color:#555}</style></head><body><main><h1>404: NOT_FOUND</h1><p>The page could not be found.</p><code>Code: NOT_FOUND</code></main></body></html>';
export function stealthAdminNotFound(response,page=false){return page?setHtmlSecurityHeaders(response).status(404).setHeader('Content-Type','text/html; charset=utf-8').send(stealthPage):response.status(404).json({error:{code:'NOT_FOUND',message:'Not Found'}})}
const validBootstrap = value => {
  const configured=String(process.env.ADMIN_OWNER_BOOTSTRAP_KEY||''),supplied=String(value||'');
  return configured.length>=16&&supplied.length===configured.length&&timingSafeEqual(Buffer.from(supplied),Buffer.from(configured));
};

export function rejectBannedAdmin(response, page = false) {
  if (!page) return response.status(403).json({ code: 'ADMIN_DEVICE_BANNED', message: bannedMessage, attemptsRemaining: 0 });
  return setHtmlSecurityHeaders(response).status(403).setHeader('Content-Type', 'text/html; charset=utf-8').send(
    '<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>قفل أمني | أدفانسد برو</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#260b12;color:#fff1f2;font-family:Tahoma,Arial,sans-serif}' +
    'main{margin:24px;padding:clamp(24px,6vw,48px);max-width:36rem;border:1px solid #fb7185;border-radius:20px;background:#4c0519;text-align:center}p{line-height:1.8}</style>' +
    '<main><h1>قفل أمني</h1><p>' + bannedMessage + '</p></main></html>',
  );
}

export function adminSecurityUnavailable(response) {
  return response.status(503).json({ message: 'تعذر التحقق الأمني مؤقتًا. حاول مرة أخرى بعد قليل.' });
}

export async function guardAdminRequest(request, response, { page = false, issueBrowser = false, bootstrapKey = null, recoveryDeviceHash = null, allowOwnerRecovery = false } = {}) {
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
    let ownerState=await adminSecurityRpc('check_admin_owner_device',{p_device_hash:identity.p_device_hash,p_platform_hash:identity.p_platform_hash,p_is_windows:identity.p_is_windows});
    const canRecover=/^[a-f0-9]{64}$/.test(String(recoveryDeviceHash||''))&&identity.p_is_windows&&identity.p_device_hash;
    if(ownerState==='denied'&&canRecover){
      const previousState=await adminSecurityRpc('check_admin_owner_device',{p_device_hash:recoveryDeviceHash,p_platform_hash:identity.p_platform_hash,p_is_windows:true});
      if(previousState==='trusted'){
        const recovered=await adminSecurityRpc('claim_admin_owner_device',{p_device_hash:identity.p_device_hash,p_platform_hash:identity.p_platform_hash,p_force:true});
        if(recovered)ownerState='trusted';
      }
    }
    if(ownerState==='denied'&&allowOwnerRecovery&&await matchesOwnerPlatform(identity))ownerState='recovery';
    const bootstrap=validBootstrap(bootstrapKey);
    if(ownerState==='denied'&&!bootstrap){
      await adminSecurityRpc('record_admin_owner_denial',{p_ip:identity.p_ip,p_device_hash:identity.p_device_hash,p_platform_hash:identity.p_platform_hash}).catch(()=>null);
      stealthAdminNotFound(response,page);return null;
    }
    if (await adminSecurityRpc('check_admin_login_block', {
      p_ip: identity.p_ip,
      p_device_hash: identity.p_device_hash,
    })) {
      rejectBannedAdmin(response, page);
      return null;
    }
    return {...identity,owner_state:ownerState,bootstrap};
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
