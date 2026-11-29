import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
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
export const inspectBinding = (request, order, { allowAnchorBootstrap = false, repairAnchor = false } = {}) => {
  if (isInAppBrowser(request.headers?.['user-agent'])) return { ok: false, code: 'IN_APP_BROWSER' };
  if (!Object.prototype.hasOwnProperty.call(order || {}, 'device_bind_token_hash')) return { legacy: true, ok: false };
  if (!order?.device_bind_token_hash) return { ok: false, code: 'DEVICE_BIND_REQUIRED' };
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
const handoffSecret = () => process.env.DEVICE_DNA_SECRET || process.env.ENCRYPTION_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
const handoffSignature = (order, expires) => createHmac('sha256', handoffSecret())
  .update(JSON.stringify(['order-details', order.id, order.device_bind_token_hash, expires])).digest('hex');

export function issueDetailsHandoff(order) {
  const expires = Math.floor(Date.now() / 1000) + handoffLifetime;
  return expires + '.' + handoffSignature(order, expires);
}

export function inspectDetailsHandoff(request, order, proof) {
  const [, timestamp, signature] = /^(\d{1,12})\.([a-f0-9]{64})$/.exec(String(proof || '')) || [];
  const expires = Number(timestamp), now = Math.floor(Date.now() / 1000);
  const country = String(request.headers?.['x-vercel-ip-country'] || request.headers?.['cf-ipcountry'] || '').toUpperCase().slice(0, 8);
  if (!handoffSecret() || !timestamp || expires <= now || expires > now + handoffLifetime
    || order.status === 'suspended_security'
    || (order.registered_country_code && country && order.registered_country_code !== country)
    || !safeEqual(signature, handoffSignature(order, expires))) return { ok: false };
  return inspectBinding(request, order, { allowAnchorBootstrap: true });
}

export function detailsBinding(request, response, order) {
  const proof = request.method === 'GET' && request.headers?.['x-order-details-proof'];
  if (!proof) return inspectBinding(request, order);
  const result = inspectDetailsHandoff(request, order, proof);
  if (result.ok) response.setHeader('x-device-bind-anchor', result.rawToken);
  return { ...result, handoffRejected: !result.ok };
}
export const createBinding = () => {
  const rawToken = randomBytes(32).toString('base64url');
  return { rawToken, tokenHash: hash(rawToken) };
};
export const setBindingCookie = (request, response, orderId, rawToken) => {
  const domain = isOfficialHost(requestHost(request)) ? '; Domain=.advpro.app' : '';
  response.setHeader('Set-Cookie', `${bindingCookieName(orderId)}=${encodeURIComponent(rawToken)}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax${domain}`);
};
export function deviceResetStatus(order) {
  const customer = Array.isArray(order.customers) ? order.customers[0] : order.customers;
  return {
    used: order.customer_device_resets_used || 0,
    available: transferEligibleStatuses.has(order.status) && order.payment_status === 'paid' && Date.parse(order.expires_at) > Date.now()
      && Boolean(order.locked_device_fingerprint_hash) && !activeCooldown(order),
    ownershipRequired: Boolean(order.customer_email?.trim() || customer?.email?.trim() || String(order.customer_phone || '').match(/[0-9٠-٩۰-۹]/g)?.length >= 4),
  };
}

export function bindingError(response, order, code = 'DEVICE_MISMATCH', lookup = {}) {
  const trustedDevice = order.locked_device_name || [order.locked_os_name, order.locked_browser_family].filter(Boolean).join(' • ') || 'المتصفح والجهاز الموثّقان';
  const reset = deviceResetStatus(order);
  return response.status(403).setHeader('Cache-Control', 'private, no-store').json({
    ...lookup,
    allowed: false,
    code,
    message: code === 'GEO_MISMATCH' ? 'تغيّرت دولة الاتصال. أوقف الـ VPN وافتح الاشتراك من نفس الدولة الموثّقة.' : 'هذا الاشتراك مربوط بمتصفح وجهاز آخر.',
    trustedDevice,
    ...(code === 'DEVICE_MISMATCH' ? {
      bound_device_label: trustedDevice,
      resets_used: reset.used,
      resets_limit: resetsLimit,
      can_reset_device: reset.available && reset.used < resetsLimit,
      deviceReset: reset,
    } : {}),
  });
}

export function sendDeviceCheckedLookup(request, response, order, result) {
  const binding = inspectBinding(request, order, { allowAnchorBootstrap: true });
  if (binding.code === 'DEVICE_MISMATCH' && order.status !== 'suspended_security') {
    return bindingError(response, order, binding.code, result);
  }
  return response.status(200).setHeader('Cache-Control', 'private, no-store').json(result);
}
