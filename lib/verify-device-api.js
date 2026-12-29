import { crunchyrollNetwork } from './crunchyroll-network.js';
import { isIP } from 'node:net';
import { sendAdministrativeOrderBlock } from './subscription-expiry.js';
import { transferId, validTransfer } from './transfer-link.js';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { parseDetailedDeviceInfo } from './device-info.js';
import { normalizeDeviceLabel, bindingError, createDeviceBinding, deviceResetStatus, inspectBinding, inspectDetailsHandoff, issueDetailsHandoff, sameProfile, resetFields, setBindingCookie } from './device-binding.js';
import { activeCooldown, sendCooldown } from './security-strikes.js';
import { isInAppBrowser } from './browser-context.js';
import { normalizeOrderNumber } from './order-number.js';
import { isCrossOriginAdminRequest } from './admin-security.js';
import { adminOrderPreview } from './admin-order-preview.js';
import { isAdminHost, requestHost } from './host-routing.js';
import { resolveLookupTicket } from './lookup-ticket.js';
import { takePublicRateLimit, trustedClientIp } from './shared-rate-limit.js';
import { notifyTransferLock } from './telegram-notifier.js';

const clientIp = request => trustedClientIp(request) || 'unknown';
const customerPortal = request => ({
  'advpro.app': 'home',
  'anime.advpro.app': 'anime',
  'gpt.advpro.app': 'gpt',
  'warranty.advpro.app': 'warranty',
  'my.advpro.app': 'loyalty',
})[requestHost(request)] || 'unknown';
const config = () => ({ url: process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY });
const db = (path, options = {}) => {
  const { url, key } = config();
  return fetch(`${url}/rest/v1/${path}`, { ...options, headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(options.headers || {}) } });
};
const cleanToken = value => /^[a-zA-Z0-9_-]{16,128}$/.test(String(value || '')) ? String(value) : null;
const orderToken = (request, presented) => String(presented || '').startsWith('lt_')
  ? resolveLookupTicket(request, presented)
  : cleanToken(presented);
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
const bindingSelect = 'id,order_number,service_type,status,payment_status,customer_phone,locked_device_fingerprint_hash,locked_device_name,device_physical_signals,trusted_browser_hashes,free_resets_remaining,registered_city_hash,registered_country_code,device_last_seen_at,security_strikes,cooldown_until,acknowledged_at,device_bind_token_hash,locked_browser_fingerprint_hash,locked_browser_family,locked_os_name';
const webviewMessage = 'افتح الرابط في متصفح Safari أو Chrome الأساسي.';

export function readDna(request) {
  const ua = String(request.headers['user-agent'] || '');
  const body = request.body || {};
  // Accept old clients but never use their hardware fingerprints for access.
  const hints = body.clientHints || {};
  const detailed = parseDetailedDeviceInfo(ua, hints);
  const physicalSignals = { os: detailed.os.replace(/ [0-9/]+$/, ''), category: detailed.category };
  return {
    physicalCoreDna: hash(JSON.stringify(physicalSignals)),
    browserDna: hash(JSON.stringify({ ...physicalSignals, browser: detailed.browser })),
    physicalSignals, detailed,
    deviceName: normalizeDeviceLabel(detailed) || 'جهاز جديد',
  };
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
export const location = request => {
  const country = /^[A-Z]{2}$/.test(request.headers['x-vercel-ip-country'])?request.headers['x-vercel-ip-country']:null;
  let city = !country ? '' : String(request.headers['x-vercel-ip-city'] || '').slice(0, 100);
  try { city = decodeURIComponent(city); } catch {}
  city = city.replace(/[<>\r\n]/g, '').trim();
  const cityHash = city && secret() ? createHmac('sha256', secret()).update(`${country}:${city.trim().toLowerCase()}`).digest('hex') : null;
  const ip = clientIp(request);
  return { country, cityHash, cityName: city || null, ip: isIP(ip) ? ip : null };
};
const event = (orderId, dna, geo, decision, confidence, withId = false) => db('device_access_events', {
  method: 'POST', ...(withId ? {headers:{Prefer:'return=representation'}} : {}), body: JSON.stringify({ order_id: orderId, physical_core_hash: dna.physicalCoreDna, browser_dna_hash: dna.browserDna, device_name: dna.deviceName, city_hash: geo.cityHash, city_name: geo.cityName, country_code: geo.country || null, ip_address: geo.ip, decision, confidence }),
});
const unavailableLocation = response => response.status(403).json({
  code:'GEO_COUNTRY_UNAVAILABLE',
  message:'تعذّر تأكيد دولة الاتصال. أعد المحاولة من اتصالك المعتاد قبل توثيق الجهاز أو نقله.',
});

const resetErrors = {
  NOT_FOUND: [404, 'رابط الطلب غير صالح.'],
  DEVICE_RESET_OWNERSHIP: [403, 'آخر 4 أرقام لا تطابق رقم الجوال المعتمد للطلب.'],
  DEVICE_RESET_USED: [409, 'تم استهلاك فرصة نقل الجهاز المجانية (1 / 1) لهذا الطلب.'],
  DEVICE_RESET_CHANGED: [409, 'تغيّر الجهاز المسجّل. أعد الاستعلام عن الطلب.'],
  DEVICE_RESET_UNAVAILABLE: [409, 'نقل الجهاز غير متاح حاليًا لهذا الطلب.'],
  DEVICE_RESET_RATE_LIMITED: [429, 'محاولات تحقق كثيرة. حاول بعد 15 دقيقة.'],
  DEVICE_RESET_LOCKED: [423, 'تم قفل نقل الجهاز لهذا الطلب. تواصل مع الدعم.'],
  DEVICE_RESET_LOCKED_NEW: [423, 'تم قفل نقل الجهاز لهذا الطلب. تواصل مع الدعم.'],
};

export async function resetDevice(request, response) {
  response.setHeader('Cache-Control', 'private, no-store');
  if (request.method !== 'POST') return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
  if (isCrossOriginAdminRequest(request)) return response.status(403).json({ message: 'طلب غير مسموح.' });
  if (isAdminHost(requestHost(request))) return response.status(403).json({ message: 'نقل الجهاز متاح من بوابة الطلب.' });
  if (isInAppBrowser(request.headers['user-agent'])) return response.status(403).json({ code: 'IN_APP_BROWSER', message: webviewMessage });
  const rate = await takePublicRateLimit({ db, request, scope:'device_reset', limit:30, windowSeconds:60 });
  if (rate === null) return response.status(503).json({ message:'تعذر التحقق من حد الطلبات مؤقتًا.' });
  if (!rate) return response.status(429).setHeader('Retry-After', '60').json({ message: 'طلبات كثيرة، حاول بعد دقيقة.' });
  const { url, key } = config();
  if (!url || !key || !secret()) return response.status(503).json({ message: 'نقل الجهاز غير متاح مؤقتًا.' });
  const body = request.body || {};
  if (body.transferConfirmed !== true) return response.status(400).json({ code:'DEVICE_TRANSFER_CONFIRMATION_REQUIRED', message:'أكّد استهلاك فرصة نقل الجهاز قبل المتابعة.' });
  const presented = body.tracking_token ?? body.token;
  const ticket = body.transferTicket;
  const linkedId = typeof ticket === 'string' && transferId(ticket);
  const expiredLink = () => response.status(410).json({message:'انتهت صلاحية رابط النقل أو استُخدم. اطلب رابطًا جديدًا من الجهاز الموثّق.'});
  if (ticket !== undefined && (!linkedId || presented)) return expiredLink();
  const token = orderToken(request, presented);
  if (!token && String(presented || '').startsWith('lt_')) {
    return response.status(400).json({ message: 'انتهت صلاحية رابط التحقق. أعد الاستعلام عن الطلب.' });
  }
  const number = normalizeOrderNumber(body.order_number ?? body.orderNumber);
  const dna = readDna(request);
  if (!linkedId && (!token && !/^\d{1,30}$/.test(number))) {
    return response.status(400).json({ message: 'بيانات الطلب أو الجهاز غير مكتملة.' });
  }
  const params = new URLSearchParams({ select: 'id,service_type,tracking_token,device_bind_token_hash,locked_os_name,locked_browser_family,customer_phone,risk_score,proof_verdict,primary_login_used', limit: '2' });
  if (linkedId) params.set('id', 'eq.' + linkedId);
  else if (token) params.set('tracking_token', 'eq.' + token);
  else params.set('or', `(order_number.eq.${number},order_number.eq.#${number})`);
  const unavailable = () => response.status(502).json({ message: 'تعذر نقل الجهاز. أعد المحاولة.' });
  try {
    const found = await db('orders?' + params);
    if (!found.ok) return unavailable();
    const rows = await found.json();
    const [order] = rows;
    if(order && (order.primary_login_used || order.risk_score>=50 || (order.proof_verdict && order.proof_verdict!=='MATCH')))return response.status(403).json({code:'MANUAL_REVIEW',message:'يتطلب نقل الجهاز مراجعة الإدارة.'});
    if (linkedId && (!order || !validTransfer(order, ticket))) return expiredLink();
    if (rows.length !== 1 || !order.tracking_token) return response.status(404).json({ message: 'رابط الطلب غير صالح.' });
    if (token && !(await consumeChallenge(token, body.challenge))) {
      return response.status(409).json({ message: 'انتهى التحقق الأمني. أعد المحاولة.' });
    }
    if (inspectBinding(request, order, { allowAnchorBootstrap:true, repairAnchor:true }).ok || (!linkedId && sameProfile(order, dna.detailed)))
      return response.status(409).json({ code:'DEVICE_REVERIFY', message:'أعد التحقق من ملكية الطلب دون استهلاك فرصة النقل.' });
    const geo = location(request);
    if (order.service_type === 'crunchyroll' && !geo.country) return unavailableLocation(response);
    const binding = createDeviceBinding(request, order.id);
    let verificationInput = normalizeDigits(String(body.verificationInput || '').trim().slice(0, 16));
    if (!/^[0-9]{4}$/.test(verificationInput)) {
      return response.status(400).json({ code: 'VERIFICATION_INPUT_REQUIRED', message: 'أدخل آخر 4 أرقام من رقم الجوال المعتمد.' });
    }
    const reset = await db('rpc/customer_reset_order_device', {
      method: 'POST',
      body: JSON.stringify({
        p_order_id: order.id, p_tracking_token: order.tracking_token,
        p_verification_input: verificationInput,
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
      if (code === 'DEVICE_RESET_LOCKED_NEW') await notifyTransferLock(order.order_number || '').catch(() => false);
      if (code === 'DEVICE_RESET_RATE_LIMITED') response.setHeader('Retry-After', '900');
      let attemptsRemaining;
      if (code === 'DEVICE_RESET_OWNERSHIP') {
        const attempts = await db(`customer_device_reset_attempts?select=failures&order_id=eq.${encodeURIComponent(order.id)}&limit=1`).catch(() => null);
        if (attempts?.ok) {
          const [record] = await attempts.json().catch(() => []);
          if (Number.isInteger(record?.failures)) attemptsRemaining = Math.max(0, 5 - record.failures);
        }
      }
      return response.status(status).json({ code, message, ...(attemptsRemaining === undefined ? {} : { attemptsRemaining }) });
    }
    setBindingCookie(request, response, binding);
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
  const { url, key } = config();
  if (!url || !key || !secret()) return response.status(503).json({ message: 'التحقق الأمني غير متاح مؤقتًا.' });
  const presentedToken = String(request.body?.token || '');
  const token = orderToken(request, presentedToken), action = String(request.body?.action || 'verify');
  if (!token) return response.status(400).json({ message: 'رابط الطلب غير صالح.' });
  if (await adminOrderPreview(request, response, db, { tracking_token: 'eq.' + token })) return response;
  if (isInAppBrowser(request.headers['user-agent'])) return response.status(403).json({ allowed: false, code: 'IN_APP_BROWSER', message: webviewMessage });
  if (!['challenge', 'verify', 'resume'].includes(action)) return response.status(400).json({ message: 'إجراء التحقق غير صالح.' });
  const rate = await takePublicRateLimit({ db, request, scope:'device_verify', limit:30, windowSeconds:60 });
  if (rate === null) return response.status(503).json({ message:'تعذر التحقق من حد الطلبات مؤقتًا.' });
  if (!rate) return response.status(429).setHeader('Retry-After', '60').json({ message: 'طلبات كثيرة، حاول بعد دقيقة.' });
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
  const existing = inspectBinding(request, order, { allowAnchorBootstrap: true, repairAnchor: true });
  if (activeCooldown(order) && !existing.ok) {
    return sendCooldown(response, order);
  }
  if (action === 'challenge') {
    const challenge = await issueChallenge(token);
    return challenge ? response.status(200).setHeader('Cache-Control', 'private, no-store').json({ challenge }) : response.status(502).json({ message: 'تعذر إنشاء التحدي الأمني.' });
  }
  if (action === 'resume') {
    const binding = inspectDetailsHandoff(request, order, request.body?.proof);
    if (!binding.ok) return response.status(403).setHeader('Cache-Control', 'private, no-store').json({ allowed: false });
    return response.status(200).setHeader('Cache-Control', 'private, no-store').json({ allowed: true, trackingToken: token, bindAnchor: binding.rawToken });
  }
  const dna = readDna(request);
  if (!dna) return response.status(400).json({ message: 'بيانات الجهاز غير مكتملة.' });
  if (!(await consumeChallenge(token, request.body?.challenge))) return response.status(409).json({ message: 'انتهى التحدي الأمني أو استُخدم سابقًا. أعد المحاولة.' });
  const { physicalCoreDna, browserDna, physicalSignals, detailed } = dna;
  const geo = location(request), now = new Date().toISOString();

  if (order.status === 'suspended_security') {
    await event(order.id, dna, geo, 'blocked_existing_lock', 0);
    return response.status(403).json({ allowed: false, locked: true, state: 'security_review_required', securityStrikes: order.security_strikes });
  }

  if (!order.locked_device_fingerprint_hash && !order.device_bind_token_hash) {
    if (/^[0-9]{4}$/.test(String(request.body?.phoneLast4 || ''))) {
      const binding = createDeviceBinding(request, order.id);
      const claim = await db('rpc/claim_order_first_device', { method:'POST', body:JSON.stringify({
        p_order_id:order.id, p_tracking_token:token, p_phone_last4:request.body.phoneLast4,
        p_device:{ token_hash:binding.tokenHash, physical_hash:physicalCoreDna, browser_hash:browserDna,
          name:dna.deviceName, signals:physicalSignals, browser_family:detailed.browser,
          os:detailed.os || detailed.deviceType, city_hash:geo.cityHash, city_name:geo.cityName, country:geo.country || null },
      }) });
      if (!claim.ok) return response.status(503).json({ message:'تعذر توثيق الجهاز مؤقتًا.' });
      const result = await claim.json();
      if (result?.code === 'PHONE_LAST4_INVALID') return response.status(401).json({ code:result.code, attemptsRemaining:result.attempts_remaining, message:'الأرقام لا تطابق رقم الجوال المسجل في الطلب.' });
      if (result?.code === 'PHONE_LAST4_LOCKED') return response.status(423).json({ code:result.code, message:'تم قفل التحقق لهذا الطلب. تواصل مع الدعم.' });
      if (result?.code !== 'OK') return response.status(409).json({ code:result?.code, message:'تعذر توثيق الجهاز لهذا الطلب.' });
      setBindingCookie(request, response, binding);
      await event(order.id, dna, geo, 'first_device_claimed', 1).catch(() => null);
      return response.status(200).json({ allowed:true, trackingToken:token, bindAnchor:binding.rawToken,
        state:'trusted_first_device',
        ...(request.body.handoff === true ? { proof:issueDetailsHandoff({ ...order, device_bind_token_hash:binding.tokenHash }) } : {}) });
    }
    const binding = createDeviceBinding(request, order.id);
    const where = new URLSearchParams({ id:'eq.' + order.id, device_bind_token_hash:'is.null',
      locked_device_fingerprint_hash:'is.null' });
    const claimed = await db('orders?' + where, { method:'PATCH', headers:{Prefer:'return=representation'},
      body:JSON.stringify({ device_bind_token_hash:binding.tokenHash,
        locked_device_fingerprint_hash:physicalCoreDna, locked_browser_fingerprint_hash:browserDna,
        locked_device_name:dna.deviceName, locked_browser_family:detailed.browser,
        locked_os_name:detailed.os || detailed.deviceType, device_physical_signals:physicalSignals,
        trusted_browser_hashes:[browserDna], registered_city_hash:geo.cityHash,
        registered_city_name:geo.cityName, registered_country_code:geo.country || null,
        device_last_seen_at:now, updated_at:now }) });
    if (!claimed.ok) return response.status(503).json({ message:'تعذر توثيق الجهاز مؤقتًا.' });
    const rows = await claimed.json();
    if (!rows.length) return response.status(409).json({ message:'تم توثيق هذا الطلب بجهاز آخر. أعد الاستعلام.' });
    setBindingCookie(request, response, binding);
    await event(order.id, dna, geo, 'first_device_claimed', 1).catch(() => null);
    return response.status(200).json({ allowed:true, trackingToken:token, bindAnchor:binding.rawToken,
      state:'trusted_first_device', deviceReset:deviceResetStatus({ ...order, locked_device_fingerprint_hash:physicalCoreDna }),
      ...(request.body?.handoff === true ? { proof:issueDetailsHandoff({ ...order, device_bind_token_hash:binding.tokenHash }) } : {}) });
  }

  const recover = !existing.ok && sameProfile(order, detailed);
  if (!existing.ok) {
    const digits = normalizeDigits(request.body.phoneLast4);
    if (!recover || !/^\d{4}$/.test(digits)) {
      if (!recover) {
        const differentPlatform = order.locked_os_name && detailed.os &&
          order.locked_os_name.split(' ')[0] !== detailed.os.split(' ')[0];
        await event(order.id, dna, geo, differentPlatform ? 'blocked_strict_hardware' : 'blocked_missing_browser_binding', 0);
      }
      return bindingError(response, order, 'DEVICE_MISMATCH', {
        showVerifiedDevice: true, currentDeviceSummary: normalizeDeviceLabel(detailed) || 'جهازك الحالي', canRecover: recover,
      });
    }
    if (isCrossOriginAdminRequest(request)) return response.status(403).json({ message:'طلب غير مسموح.' });
    const check = await db('rpc/verify_order_phone_last4', { method:'POST',
      body:JSON.stringify({ p_order_id:order.id, p_last4:digits }) });
    const result = check.ok && await check.json();
    if (result?.status === 'locked') return response.status(423).json({ code:'PHONE_LAST4_LOCKED', message:'تم قفل التحقق لهذا الطلب. تواصل مع الدعم.' });
    if (result?.status === 'invalid') return response.status(401).json({ code:'PHONE_LAST4_INVALID', attemptsRemaining:result.attempts_remaining });
    if (result?.status !== 'verified') return response.status(503).json({ message:'تعذر تأكيد ملكية الطلب. تواصل مع الدعم.' });
  }

  // Compare and swap so a concurrent reset or administrative change wins.
  const replacement = existing.signed ? null : createDeviceBinding(request, order.id);
  const where = new URLSearchParams({ id:'eq.' + order.id, tracking_token:'eq.' + token,
    status:'eq.' + order.status, device_bind_token_hash:order.device_bind_token_hash ? 'eq.' + order.device_bind_token_hash : 'is.null' });
  if (replacement) {
    where.set('locked_device_fingerprint_hash', order.locked_device_fingerprint_hash ? 'eq.' + order.locked_device_fingerprint_hash : 'is.null');
    if (recover) where.set('customer_phone', 'eq.' + order.customer_phone);
  }
  const updated = await db('orders?' + where, {
    method: 'PATCH', headers: { Prefer: 'return=representation' },
    body: JSON.stringify({
      ...(replacement ? { device_bind_token_hash:replacement.tokenHash, locked_device_fingerprint_hash:physicalCoreDna,
        locked_browser_fingerprint_hash:browserDna, trusted_browser_hashes:[browserDna], device_physical_signals:physicalSignals,
        locked_device_name:dna.deviceName, locked_browser_family:detailed.browser, locked_os_name:detailed.os } : {}),
      ...(activeCooldown(order) ? { cooldown_until: null } : {}),
      device_last_seen_at: now, updated_at: now,
    }),
  });
  if (!updated.ok || !(await updated.json()).length) return response.status(409).json({ message: 'تغيّر التوثيق. أعد المحاولة.' });
  if (replacement) {
    setBindingCookie(request, response, replacement);
    order.device_bind_token_hash = replacement.tokenHash;
  }
  const cooldownRecovered = activeCooldown(order);
  if (cooldownRecovered) order.cooldown_until = null;
  await event(order.id, dna, geo, cooldownRecovered ? 'trusted_cooldown_recovered' : 'trusted_strict_browser', 1);
  return response.status(200).setHeader('Cache-Control', 'private, no-store').json({
    allowed: true, trackingToken: token, state: 'trusted_strict_browser', bindAnchor: replacement?.rawToken || existing.rawToken,
    deviceReset: deviceResetStatus(order),
    confidence: 1, freeResetsRemaining: order.free_resets_remaining,
    ...(request.body?.handoff === true ? { proof: issueDetailsHandoff(order) } : {}),
  });

}
