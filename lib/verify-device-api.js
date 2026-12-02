import { isIP } from 'node:net';
import { sendAdministrativeOrderBlock } from './subscription-expiry.js';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { parseDetailedDeviceInfo } from './device-info.js';
import { bindingAnchor, bindingError, createBinding, deviceResetStatus, inspectBinding, inspectDetailsHandoff, issueDetailsHandoff, matchesBindingAnchor, resetFields, setBindingCookie } from './device-binding.js';
import { activeCooldown, sendCooldown, strikeAndRespond } from './security-strikes.js';
import { canonicalDeviceCore, isInAppBrowser } from './browser-context.js';
import { normalizeOrderNumber } from './order-number.js';
import { isCrossOriginAdminRequest } from './admin-security.js';
import { adminOrderPreview } from './admin-order-preview.js';
import { isAdminHost, requestHost } from './host-routing.js';
import { resolveLookupTicket } from './lookup-ticket.js';

const buckets = new Map();
const clientIp = request => String(request.headers['x-forwarded-for'] || request.headers['x-real-ip'] || 'unknown').split(',')[0].trim();
const customerPortal = request => ({
  'advpro.app': 'home',
  'anime.advpro.app': 'anime',
  'gpt.advpro.app': 'gpt',
  'warranty.advpro.app': 'warranty',
  'my.advpro.app': 'loyalty',
})[requestHost(request)] || 'unknown';
const allowed = request => {
  const now = Date.now(), key = clientIp(request), recent = (buckets.get(key) || []).filter(time => now - time < 60_000);
  if (recent.length >= 30) return false;
  recent.push(now); buckets.set(key, recent); return true;
};
const config = () => ({ url: process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY });
const db = (path, options = {}) => {
  const { url, key } = config();
  return fetch(`${url}/rest/v1/${path}`, { ...options, headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(options.headers || {}) } });
};
const cleanHash = value => /^[a-f0-9]{64}$/.test(String(value || '')) ? String(value) : null;
const cleanToken = value => /^[a-zA-Z0-9_-]{16,128}$/.test(String(value || '')) ? String(value) : null;
const cleanSignals = value => {
  if (!value || typeof value !== 'object') return null;
  const keys = ['gpu', 'screen', 'platform', 'dpr', 'cores'], output = {};
  for (const key of keys) { const hash = cleanHash(value[key]); if (!hash) return null; output[key] = hash; }
  return output;
};
const matchScore = (known, current) => {
  if (!known || !current) return 0;
  const weights = { gpu: .3, screen: .25, platform: .25, dpr: .1, cores: .1 };
  return Object.entries(weights).reduce((score, [key, weight]) => score + (known[key] === current[key] ? weight : 0), 0);
};
// New device proofs are always signed with the dedicated key.  Older proofs
// may still be verified during the key-rotation window, but are never issued.
const secret = () => process.env.DEVICE_BINDING_SECRET;
const legacySecrets = () => [process.env.DEVICE_DNA_SECRET, process.env.ENCRYPTION_KEY].filter(Boolean);
const signaturesMatch = (value, supplied) => [secret(), ...legacySecrets()].filter(Boolean).some(key => {
  const expected = createHmac('sha256', key).update(value).digest('hex');
  return supplied.length === expected.length && timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
});
const hash = value => createHash('sha256').update(String(value)).digest('hex');
const normalizeDigits = value => String(value || '').replace(/[٠-٩۰-۹]/g, digit => String(digit.charCodeAt(0) % 16));
const resetSelect = 'expires_at,' + resetFields;
const bindingSelect = 'id,status,locked_device_fingerprint_hash,locked_device_name,device_physical_signals,trusted_browser_hashes,free_resets_remaining,registered_city_hash,registered_country_code,device_last_seen_at,security_strikes,cooldown_until,acknowledged_at,device_bind_token_hash,locked_browser_fingerprint_hash,locked_browser_family,locked_os_name';
const webviewMessage = 'افتح الرابط في متصفح Safari أو Chrome الأساسي.';

function readDna(request) {
  const ua = String(request.headers['user-agent'] || '');
  const body = request.body || {};
  const physicalSignals = cleanSignals(body.physicalSignals);
  const physicalCoreDna = cleanHash(body.physicalCoreDna);
  const browserDna = cleanHash(body.browserDna);
  if (!physicalCoreDna || !browserDna || !physicalSignals) return null;
  const hardware = body.hardware;
  const hints = body.clientHints || {};
  const clientHints = { ...hints, platform: String(hints.platform || '').slice(0, 40) };
  const detailed = parseDetailedDeviceInfo(ua, clientHints);
  if (hardware && (
    !/^\d{1,6}x\d{1,6}$/.test(hardware.screen) || hardware.gpu !== physicalSignals.gpu
    || typeof hardware.timeZone !== 'string' || hardware.timeZone.length > 100
    || physicalSignals.screen !== hash('screen:' + hardware.screen)
    || physicalCoreDna !== hash(Object.keys(physicalSignals).sort().map(key => physicalSignals[key]).join('|'))
    || browserDna !== hash(canonicalDeviceCore(ua, { ...hardware, clientHints }))
  )) return null;
  return {
    physicalCoreDna, browserDna, legacyBrowserDna: cleanHash(body.legacyBrowserDna), physicalSignals, detailed,
    deviceName: String(detailed.label || 'جهاز جديد').replace(/[<>\r\n]/g, '').slice(0, 140),
  };
}

function transferSignature(order, expires) {
  return createHmac('sha256', secret()).update(JSON.stringify(['customer-device-transfer', order.id, order.device_bind_token_hash, expires])).digest('hex');
}

function validTransferCode(order, value) {
  const [, expires, signature] = /^(\d{1,12})\.([a-f0-9]{64})$/.exec(String(value || '').trim()) || [];
  const now = Math.floor(Date.now() / 1000);
  return Boolean(order.device_bind_token_hash && expires && Number(expires) > now && Number(expires) <= now + 600 &&
    signaturesMatch(JSON.stringify(['customer-device-transfer', order.id, order.device_bind_token_hash, Number(expires)]), signature));
}
const issueChallenge = async token => {
  const nonce = randomBytes(24).toString('base64url');
  const expires = Math.floor(Date.now() / 1000) + 60;
  const tokenHash = hash(token);
  const signature = createHmac('sha256', secret()).update(`${nonce}.${expires}.${tokenHash}`).digest('hex');
  const stored = await db('device_verification_nonces', {
    method: 'POST',
    body: JSON.stringify({ nonce_hash: hash(nonce), tracking_token_hash: tokenHash, expires_at: new Date(expires * 1000).toISOString() }),
  });
  return stored.ok ? { nonce, expires, signature } : null;
};
const consumeChallenge = async (token, challenge) => {
  const nonce = String(challenge?.nonce || ''), expires = Number(challenge?.expires), supplied = String(challenge?.signature || '');
  if (!/^[a-zA-Z0-9_-]{24,64}$/.test(nonce) || !Number.isInteger(expires) || expires <= Math.floor(Date.now() / 1000) || expires > Math.floor(Date.now() / 1000) + 65 || !/^[a-f0-9]{64}$/.test(supplied)) return false;
  const tokenHash = hash(token);
  if (!signaturesMatch(`${nonce}.${expires}.${tokenHash}`, supplied)) return false;
  const params = new URLSearchParams({ nonce_hash: `eq.${hash(nonce)}`, tracking_token_hash: `eq.${tokenHash}`, used_at: 'is.null', expires_at: `gt.${new Date().toISOString()}` });
  const consumed = await db(`device_verification_nonces?${params}`, { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ used_at: new Date().toISOString() }) });
  return consumed.ok && (await consumed.json()).length === 1;
};
const location = request => {
  const country = String(request.headers['x-vercel-ip-country'] || request.headers['cf-ipcountry'] || '').toUpperCase().slice(0, 8);
  let city = String(request.headers['x-vercel-ip-city'] || '').slice(0, 100);
  try { city = decodeURIComponent(city); } catch {}
  city = city.replace(/[<>\r\n]/g, '').trim();
  const cityHash = city && secret() ? createHmac('sha256', secret()).update(`${country}:${city.trim().toLowerCase()}`).digest('hex') : null;
  const ip = clientIp(request);
  return { country, cityHash, cityName: city || null, ip: isIP(ip) ? ip : null };
};
const event = (orderId, dna, geo, decision, confidence, withId = false) => db('device_access_events', {
  method: 'POST', ...(withId ? {headers:{Prefer:'return=representation'}} : {}), body: JSON.stringify({ order_id: orderId, physical_core_hash: dna.physicalCoreDna, browser_dna_hash: dna.browserDna, device_name: dna.deviceName, city_hash: geo.cityHash, city_name: geo.cityName, country_code: geo.country || null, ip_address: geo.ip, decision, confidence }),
});
const resetErrors = {
  NOT_FOUND: [404, 'رابط الطلب غير صالح.'],
  DEVICE_RESET_OWNERSHIP: [403, 'البريد الإلكتروني أو رقم الجوال لا يطابق بيانات الطلب.'],
  DEVICE_RESET_TRANSFER_REQUIRED: [403, 'أدخل رمز النقل من بطاقة الجهاز الموثّق أو تواصل مع الدعم.'],
  DEVICE_RESET_USED: [409, 'تم استهلاك فرصة نقل الجهاز المجانية (1 / 1) لهذا الطلب.'],
  DEVICE_RESET_CHANGED: [409, 'تغيّر الجهاز المسجّل. أعد الاستعلام عن الطلب.'],
  DEVICE_RESET_UNAVAILABLE: [409, 'نقل الجهاز غير متاح حاليًا لهذا الطلب.'],
  DEVICE_RESET_RATE_LIMITED: [429, 'محاولات تحقق كثيرة. حاول بعد 15 دقيقة.'],
};

export async function resetDevice(request, response) {
  response.setHeader('Cache-Control', 'private, no-store');
  if (request.method !== 'POST') return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
  if (isCrossOriginAdminRequest(request)) return response.status(403).json({ message: 'طلب غير مسموح.' });
  if (isAdminHost(requestHost(request))) return response.status(403).json({ message: 'نقل الجهاز متاح من بوابة الطلب.' });
  if (isInAppBrowser(request.headers['user-agent'])) return response.status(403).json({ code: 'IN_APP_BROWSER', message: webviewMessage });
  if (!allowed(request)) return response.status(429).setHeader('Retry-After', '60').json({ message: 'طلبات كثيرة، حاول بعد دقيقة.' });
  const { url, key } = config();
  if (!url || !key || !secret()) return response.status(503).json({ message: 'نقل الجهاز غير متاح مؤقتًا.' });
  const body = request.body || {};
  const token = cleanToken(body.tracking_token ?? body.token);
  const number = normalizeOrderNumber(body.order_number ?? body.orderNumber);
  const dna = readDna(request);
  if (!dna || !body.hardware || (!token && !/^\d{1,30}$/.test(number))) {
    return response.status(400).json({ message: 'بيانات الطلب أو الجهاز غير مكتملة.' });
  }
  const params = new URLSearchParams({ select: 'id,tracking_token,device_bind_token_hash,customer_phone', limit: '2' });
  if (token) params.set('tracking_token', 'eq.' + token);
  else params.set('or', `(order_number.eq.${number},order_number.eq.#${number})`);
  const unavailable = () => response.status(502).json({ message: 'تعذر نقل الجهاز. أعد المحاولة.' });
  try {
    const found = await db('orders?' + params);
    if (!found.ok) return unavailable();
    const rows = await found.json();
    const [order] = rows;
    if (rows.length !== 1 || !order.tracking_token) return response.status(404).json({ message: 'رابط الطلب غير صالح.' });
    if (token && !(await consumeChallenge(token, body.challenge))) {
      return response.status(409).json({ message: 'انتهى التحقق الأمني. أعد المحاولة.' });
    }
    const binding = createBinding(), geo = location(request);
    let ownerProof = String(body.ownerProof || '').trim().slice(0, 254);
    if (/^[+()\s.\-0-9٠-٩۰-۹]+$/.test(ownerProof)) {
      ownerProof = normalizeDigits(ownerProof).replace(/\D/g, '');
      if (ownerProof.length < 7) ownerProof = '';
    }
    const reset = await db('rpc/customer_reset_order_device', {
      method: 'POST',
      body: JSON.stringify({
        p_order_id: order.id, p_tracking_token: order.tracking_token,
        p_owner_proof: ownerProof,
        p_transfer_authorized: validTransferCode(order, body.transferCode) || inspectBinding(request, order, { allowAnchorBootstrap: true }).ok,
        p_previous_binding: order.device_bind_token_hash,
        p_device: {
          token_hash: binding.tokenHash, physical_hash: dna.physicalCoreDna, name: dna.deviceName,
          signals: dna.physicalSignals, browser_hash: dna.browserDna, browser_family: dna.detailed.browser,
          os: dna.detailed.os || dna.detailed.deviceType, city_hash: geo.cityHash, city_name: geo.cityName, country: geo.country || null,
          portal: customerPortal(request),
        },
      }),
    });
    if (!reset.ok) {
      const { code } = await reset.json().catch(() => ({}));
      if (code === 'PGRST202') return response.status(503).json({ message: 'نقل الجهاز غير متاح مؤقتًا.' });
      return unavailable();
    }
    const code = await reset.json();
    if (code !== 'OK') {
      if (!Object.hasOwn(resetErrors, code)) return unavailable();
      const [status, message] = resetErrors[code];
      return response.status(status).json({ code, message });
    }
    setBindingCookie(request, response, order.id, binding.rawToken);
    return response.status(200).json({
      allowed: true, trackingToken: order.tracking_token, bindAnchor: binding.rawToken,
      deviceReset: { used: 1, available: false },
      ...(body.handoff === true ? { proof: issueDetailsHandoff({ ...order, device_bind_token_hash: binding.tokenHash }) } : {}),
    });
  } catch {
    return unavailable();
  }
}

export default async function handler(request, response) {
  response.setHeader('Cache-Control', 'private, no-store');
  if (request.method !== 'POST') return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
  if (!allowed(request)) return response.status(429).setHeader('Retry-After', '60').json({ message: 'طلبات كثيرة، حاول بعد دقيقة.' });
  const { url, key } = config();
  if (!url || !key || !secret()) return response.status(503).json({ message: 'التحقق الأمني غير متاح مؤقتًا.' });
  const presentedToken = String(request.body?.token || '');
  const token = resolveLookupTicket(request, presentedToken) || cleanToken(presentedToken), action = String(request.body?.action || 'verify');
  if (!token) return response.status(400).json({ message: 'رابط الطلب غير صالح.' });
  if (await adminOrderPreview(request, response, db, { tracking_token: 'eq.' + token })) return response;
  if (isInAppBrowser(request.headers['user-agent'])) return response.status(403).json({ allowed: false, code: 'IN_APP_BROWSER', message: webviewMessage });
  if (!['challenge', 'verify', 'resume', 'transfer-code'].includes(action)) return response.status(400).json({ message: 'إجراء التحقق غير صالح.' });
  const params = new URLSearchParams({ select: bindingSelect + ',' + resetSelect, tracking_token: `eq.${token}`, limit: '1' });
  let found = await db(`orders?${params}`);
  if (!found.ok && (await found.json().catch(() => ({}))).code === '42703') {
    params.set('select', bindingSelect);
    found = await db(`orders?${params}`);
  }
  if (!found.ok) return response.status(502).json({ message: 'تعذر التحقق من الجهاز.' });
  const [order] = await found.json();
  if (!order) return response.status(404).json({ message: 'رابط الطلب غير صالح.' });
  if (sendAdministrativeOrderBlock(response, order)) return;
  const deviceReset = deviceResetStatus(order);
  if (activeCooldown(order)) return sendCooldown(response, order);
  if (action === 'transfer-code') {
    if (!inspectBinding(request, order).ok) return bindingError(response, order);
    if (!deviceReset?.available || deviceReset.used !== 0 || deviceReset.ownershipRequired) {
      return response.status(409).json({ message: 'رمز النقل غير متاح لهذا الطلب.' });
    }
    const expires = Math.floor(Date.now() / 1000) + 600;
    return response.status(200).json({ transferCode: expires + '.' + transferSignature(order, expires) });
  }
  if (action === 'challenge') {
    const challenge = await issueChallenge(token);
    return challenge ? response.status(200).setHeader('Cache-Control', 'private, no-store').json({ challenge }) : response.status(502).json({ message: 'تعذر إنشاء التحدي الأمني.' });
  }
  if (action === 'resume') {
    const binding = inspectDetailsHandoff(request, order, request.body?.proof);
    if (!binding.ok) return response.status(403).setHeader('Cache-Control', 'private, no-store').json({ allowed: false });
    return response.status(200).setHeader('Cache-Control', 'private, no-store').json({ allowed: true, trackingToken: order.tracking_token, bindAnchor: binding.rawToken });
  }
  const dna = readDna(request);
  if (!dna) return response.status(400).json({ message: 'بيانات الجهاز غير مكتملة.' });
  if (!(await consumeChallenge(token, request.body?.challenge))) return response.status(409).json({ message: 'انتهى التحدي الأمني أو استُخدم سابقًا. أعد المحاولة.' });
  const { physicalCoreDna, browserDna, legacyBrowserDna, physicalSignals, detailed } = dna;
  const geo = location(request), now = new Date().toISOString();
  const issueBinding = async (update, state) => {
    const binding = createBinding();
    const where = new URLSearchParams({
      id: 'eq.' + order.id,
      device_bind_token_hash: 'is.null',
      locked_device_fingerprint_hash: order.locked_device_fingerprint_hash ? 'eq.' + order.locked_device_fingerprint_hash : 'is.null',
    });
    const saved = await db('orders?' + where, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        ...update,
        device_bind_token_hash: binding.tokenHash,
        locked_browser_fingerprint_hash: browserDna,
        locked_browser_family: detailed.browser,
        locked_os_name: detailed.os || detailed.deviceType,
        updated_at: now,
      }),
    });
    if (!saved.ok) return response.status(502).json({ message: 'تعذر تثبيت ربط المتصفح. أعد المحاولة.' });
    if (!(await saved.json()).length) {
      const currentResult = await db('orders?' + new URLSearchParams({ select:'locked_device_name,locked_browser_family,locked_os_name,locked_device_fingerprint_hash,status,cooldown_until,' + resetSelect, id:'eq.' + order.id, limit:'1' }));
      const [current] = currentResult.ok ? await currentResult.json() : [];
      const reset = deviceResetStatus(current || order);
      if (reset.available && reset.used === 0) return bindingError(response, current || order);
      return bindingError(response, current || order);
    }
    setBindingCookie(request, response, order.id, binding.rawToken);
    await event(order.id, dna, geo, state === 'registered' ? 'registered_strict_browser' : 'strict_binding_migrated', 1);
    return response.status(200).setHeader('Cache-Control', 'private, no-store').json({
      allowed: true, trackingToken: order.tracking_token, state, bindAnchor: binding.rawToken,
      ...(request.body?.handoff === true ? { proof: issueDetailsHandoff({ ...order, device_bind_token_hash: binding.tokenHash }) } : {}),
    });
  };

  if (order.status === 'suspended_security') {
    await event(order.id, dna, geo, 'blocked_existing_lock', 0);
    return response.status(403).json({ allowed: false, locked: true, state: 'security_review_required', securityStrikes: order.security_strikes });
  }

  if (!order.locked_device_fingerprint_hash) {
    return issueBinding({ locked_device_fingerprint_hash: physicalCoreDna, locked_device_name: dna.deviceName, device_physical_signals: physicalSignals, trusted_browser_hashes: [browserDna], registered_city_hash: geo.cityHash, registered_city_name: geo.cityName, registered_country_code: geo.country || null, device_last_seen_at: now }, 'registered');
  }

  const exactHardware = order.locked_device_fingerprint_hash === physicalCoreDna;
  if (!order.device_bind_token_hash) {
    const knownBrowsers = Array.isArray(order.trusted_browser_hashes) ? order.trusted_browser_hashes : [];
    if (exactHardware && (!knownBrowsers.length || knownBrowsers.includes(browserDna) || knownBrowsers.includes(legacyBrowserDna))) {
      return issueBinding({ device_physical_signals: physicalSignals, locked_device_name: dna.deviceName, trusted_browser_hashes: [browserDna], registered_country_code: order.registered_country_code || geo.country || null, registered_city_hash: order.registered_city_hash || geo.cityHash, registered_city_name: geo.cityName, device_last_seen_at: now }, 'strict_binding_registered');
    }
  }

  const binding = inspectBinding(request, order, { allowAnchorBootstrap: true, repairAnchor: true });
  const recoverCookie = !binding.ok && order.device_bind_token_hash && exactHardware && matchesBindingAnchor(request, order);
  if (!binding.ok && !recoverCookie) {
    const decision = exactHardware ? 'blocked_missing_browser_binding' : 'blocked_strict_hardware';
    const access = await event(order.id, dna, geo, decision, matchScore(order.device_physical_signals, physicalSignals), true);
    if (deviceReset?.available && deviceReset.used === 0) return bindingError(response, order);
    const [accessEvent] = access.ok ? await access.json().catch(() => []) : [];
    if (exactHardware || deviceReset?.used < 1) return bindingError(response, order);
    return strikeAndRespond({ db, response, order, reason:'DEVICE_MISMATCH',
      metadata:{ decision, device_access_event_id:accessEvent?.id, device_name:dna.deviceName, hardware_mismatch:true, reset_used:true, country:geo.country||null, ip:geo.ip }, fallback:()=>bindingError(response, order) });
  }
  const where = new URLSearchParams({ id: 'eq.' + order.id, device_bind_token_hash: 'eq.' + order.device_bind_token_hash });
  const updated = await db('orders?' + where, {
    method: 'PATCH', headers: { Prefer: 'return=representation' },
    body: JSON.stringify({
      ...(request.body?.hardware && exactHardware ? { locked_browser_fingerprint_hash: browserDna, trusted_browser_hashes: [browserDna] } : {}),
      device_last_seen_at: now, updated_at: now,
    }),
  });
  if (!updated.ok || !(await updated.json()).length) return response.status(409).json({ message: 'تغيّر التوثيق. أعد المحاولة.' });
  const rawToken = recoverCookie ? bindingAnchor(request) : binding.rawToken;
  if (recoverCookie || binding.needsAnchor) setBindingCookie(request, response, order.id, rawToken);
  await event(order.id, dna, geo, 'trusted_strict_browser', 1);
  return response.status(200).setHeader('Cache-Control', 'private, no-store').json({
    allowed: true, trackingToken: order.tracking_token, state: 'trusted_strict_browser', bindAnchor: recoverCookie || binding.needsAnchor ? rawToken : undefined,
    deviceReset,
    confidence: 1, freeResetsRemaining: order.free_resets_remaining,
    ...(request.body?.handoff === true ? { proof: issueDetailsHandoff(order) } : {}),
  });

}
