import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { requestHost, isOfficialHost } from './host-routing.js';
import { isInAppBrowser } from './browser-context.js';
import { activeCooldown } from './security-strikes.js';

const transferEligibleStatuses = new Set(['active', 'pending_assignment', 'delivered', 'no_security_action', 'security_action_required', 'awaiting_customer', 'follow_up_complete']);
const resetsLimit = 1;
export const resetFields = 'customer_device_resets_used,payment_status,customer_email,customer_phone,customers(email)';
export const lookupBindingFields = 'locked_device_name,locked_device_fingerprint_hash,device_bind_token_hash,locked_browser_family,locked_os_name,cooldown_until,' + resetFields;

const hash = value => createHash('sha256').update(String(value || '')).digest('hex');
const safeEqual = (left, right) => {
  const a = Buffer.from(String(left || '')), b = Buffer.from(String(right || ''));
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
};
export const bindingCookieName = orderId => `ap_bind_${String(orderId || '').replace(/-/g, '').slice(0, 16)}`;
export const bindingAnchor = request => String(request.headers?.['x-device-bind-anchor'] || request.body?.bindAnchor || '').trim();
export const matchesBindingAnchor = (request, order) => {
  const anchor = bindingAnchor(request);
  return Boolean(anchor && safeEqual(hash(anchor), order.device_bind_token_hash));
};
const sign = value => createHmac('sha256', process.env.DEVICE_BINDING_SECRET).update(value).digest('hex');
export function signedDevice(request) {
  if (!process.env.DEVICE_BINDING_SECRET) return null;
  for (const part of String(request.headers?.cookie || '').split(';')) {
    const match = /^advpro_device_id=([a-f0-9-]{36})\.([a-f0-9]{64})$/.exec(part.trim());
    if (match && safeEqual(sign('cookie:' + match[1]), match[2])) return match[1];
  }
  return null;
}

// Reuse one browser ID across orders. Neither the client cache key nor the
// order hash can be replayed as the signed HttpOnly credential.
function deviceKeys(id, orderId) {
  return {
    tokenHash: sign('binding:' + orderId + ':' + id),
    rawToken: sign('cache:' + orderId + ':' + id),
  };
}
export function signedOrderBinding(request,orderId) {
  const id=signedDevice(request);
  return id ? deviceKeys(id,orderId).tokenHash : null;
}
export function createDeviceBinding(request, orderId) {
  const id = signedDevice(request) || randomUUID();
  return { ...deviceKeys(id, orderId), cookie: id + '.' + sign('cookie:' + id) };
}

export const inspectBinding = (request, order, { allowAnchorBootstrap = false, repairAnchor = false } = {}) => {
  if (isInAppBrowser(request.headers?.['user-agent'])) return { ok: false, code: 'IN_APP_BROWSER' };
  if (!Object.prototype.hasOwnProperty.call(order || {}, 'device_bind_token_hash')) return { legacy: true, ok: false };
  if (!order?.device_bind_token_hash) return { ok: false, code: 'DEVICE_BIND_REQUIRED' };
  const id = signedDevice(request);
  if (id) {
    const keys = deviceKeys(id, order.id);
    if (safeEqual(keys.tokenHash, order.device_bind_token_hash))
      return { ok: true, signed: true, rawToken: keys.rawToken, needsAnchor: bindingAnchor(request) !== keys.rawToken };
  }
  const prefix = bindingCookieName(order.id) + '=';
  const cookieToken = String(request.headers?.cookie || '').split(';').map(part => part.trim())
    .filter(part => part.startsWith(prefix)).map(part => part.slice(prefix.length))
    .find(token => safeEqual(hash(token), order.device_bind_token_hash));
  if (!cookieToken) return { ok: false, code: 'DEVICE_MISMATCH' };
  const anchor = bindingAnchor(request);
  if (!anchor && !allowAnchorBootstrap) return { ok: false, code: 'DEVICE_BIND_ANCHOR_MISSING' };
  const matchingAnchor = anchor && matchesBindingAnchor(request, order);
  if (anchor && !matchingAnchor && !repairAnchor) return { ok: false, code: 'DEVICE_MISMATCH' };
  return { ok: true, needsAnchor: !matchingAnchor, rawToken: cookieToken };
};
const handoffLifetime = 90;
const handoffSecret = () => process.env.DEVICE_BINDING_SECRET;
const legacyHandoffSecrets = () => [process.env.DEVICE_DNA_SECRET, process.env.ENCRYPTION_KEY].filter(Boolean);
const handoffSignature = (order, expires, secret = handoffSecret()) => createHmac('sha256', secret)
  .update(JSON.stringify(['order-details', order.id, order.device_bind_token_hash, expires])).digest('hex');

export function issueDetailsHandoff(order) {
  if (!handoffSecret()) throw new Error('DEVICE_BINDING_SECRET is not configured');
  const expires = Math.floor(Date.now() / 1000) + handoffLifetime;
  return expires + '.' + handoffSignature(order, expires);
}

export function inspectDetailsHandoff(request, order, proof) {
  const [, timestamp, signature] = /^(\d{1,12})\.([a-f0-9]{64})$/.exec(String(proof || '')) || [];
  const expires = Number(timestamp), now = Math.floor(Date.now() / 1000);
  if (!handoffSecret() || !timestamp || expires <= now || expires > now + handoffLifetime
    || order.status === 'suspended_security'
    || ![handoffSecret(), ...legacyHandoffSecrets()].some(secret => safeEqual(signature, handoffSignature(order, expires, secret)))) return { ok: false };
  if (!order.device_bind_token_hash) return { ok:true, unbound:true };
  return inspectBinding(request, order, { allowAnchorBootstrap: true });
}

export function detailsBinding(request, response, order) {
  const proof = request.method === 'GET' && request.headers?.['x-order-details-proof'];
  if (!proof) return inspectBinding(request, order);
  const result = inspectDetailsHandoff(request, order, proof);
  if (result.ok && result.rawToken) response.setHeader('x-device-bind-anchor', result.rawToken);
  return { ...result, handoffRejected: !result.ok };
}
export const createBinding = () => {
  const rawToken = randomBytes(32).toString('base64url');
  return { rawToken, tokenHash: hash(rawToken) };
};
export function setBindingCookie(request, response, binding) {
  const host = requestHost(request);
  const domain = isOfficialHost(host) ? '; Domain=.advpro.app' : '';
  const secure = domain || process.env.NODE_ENV === 'production' || process.env.VERCEL_ENV === 'production' ? '; Secure' : '';
  response.setHeader('Set-Cookie', 'advpro_device_id=' + binding.cookie + '; Path=/; Max-Age=31536000; HttpOnly' + secure + '; SameSite=Lax' + domain);
}
export function deviceResetStatus(order) {
  return {
    used: order.customer_device_resets_used || 0,
    available: transferEligibleStatuses.has(order.status) && order.payment_status === 'paid' && Date.parse(order.expires_at) > Date.now()
      && Boolean(order.locked_device_fingerprint_hash) && !activeCooldown(order),
  };
}

const browserFamilies = new Set(['Chrome', 'Safari', 'Firefox', 'Edge', 'Opera', 'Samsung Internet']);
const verifiedPlatform = /^(?:Windows(?: 10\/11| 10| 11)?|macOS(?: \d{1,2})?|Linux|iOS(?: \d{1,2})?|iPadOS(?: \d{1,2})?|Android(?: \d{1,2})?|Android TV|Tizen|webOS|Smart TV)$/;

export function normalizeDeviceLabel({ os, browser }) {
  return [verifiedPlatform.test(os) && os, browserFamilies.has(browser) && browser].filter(Boolean).join(' • ');
}

export function sameProfile(order, detailed) {
  const family = os => verifiedPlatform.test(os) && os.replace(/ [0-9/]+$/, '');
  const known = family(order.locked_os_name);
  return Boolean(known && known === family(detailed.os) && browserFamilies.has(detailed.browser)
    && order.locked_browser_family === detailed.browser);
}

function verifiedDeviceSummary(order) {
  const os = String(order.locked_os_name || '').trim();
  const browser = String(order.locked_browser_family || '').trim();
  const device = verifiedPlatform.test(os)
    ? /^iOS\b/.test(os) ? 'iPhone · ' + os : /^iPadOS\b/.test(os) ? 'iPad · ' + os : os
    : null;
  return { device, browser: browserFamilies.has(browser) ? browser : null };
}

export async function bindingError(response, order, code = 'DEVICE_MISMATCH', { showVerifiedDevice = false, canRecover = false, currentDeviceSummary = 'جهازك الحالي' } = {}) {
  const explanation = await staticErrorMessage({ code: code === 'DEVICE_MISMATCH' ? 'DEVICE_MISMATCH' : 'TRANSFER_LIMIT_EXHAUSTED' });
  const trustedDevice = 'الجهاز والمتصفح الموثّقان';
  const reset = deviceResetStatus(order);
  const trustedDeviceSummary = normalizeDeviceLabel({ os:order.locked_os_name, browser:order.locked_browser_family }) || 'جهاز موثّق';
  return response.status(403).setHeader('Cache-Control', 'private, no-store').json({
    allowed: false,
    code,
    message: explanation.message,
    explanation,
    trustedDevice,
    ...(code === 'DEVICE_MISMATCH' ? {
      orderRef: String(order.order_number || '').replace(/[^0-9]/g, '').slice(0, 30),
      trustedDeviceSummary,
      currentDeviceSummary, canRecover,
      transferRemaining: !canRecover && reset.available && reset.used < resetsLimit ? 1 : 0,
      canTransfer: !canRecover && reset.available && reset.used < resetsLimit,
      bound_device_label: trustedDevice,
      ...(showVerifiedDevice ? { verified_device: verifiedDeviceSummary(order) } : {}),
      resets_used: reset.used,
      resets_limit: resetsLimit,
      can_reset_device: !canRecover && reset.available && reset.used < resetsLimit,
      deviceReset: reset,
    } : {}),
  });
}

export function sendDeviceCheckedLookup(request, response, order, result) {
  const binding = inspectBinding(request, order, { allowAnchorBootstrap: true });
  if (binding.code === 'DEVICE_MISMATCH' && order.status !== 'suspended_security') {
    // The lookup result contains only a short-lived ticket. Let the device
    // verification flow show the mismatch without exposing a durable token in a 403.
    return response.status(200).setHeader('Cache-Control', 'private, no-store').json(result);
  }
  return response.status(200).setHeader('Cache-Control', 'private, no-store').json(result);
}
import { staticErrorMessage } from './static-error-messages.js';
