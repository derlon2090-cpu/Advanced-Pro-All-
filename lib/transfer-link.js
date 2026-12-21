import { createHmac, timingSafeEqual } from 'node:crypto';

const ttl = 600000;
const signature = (order, expires) => createHmac('sha256', process.env.DEVICE_BINDING_SECRET)
  .update(JSON.stringify(['order-transfer-v1', order.id, order.device_bind_token_hash, expires]))
  .digest('base64url');

export function transferLink(order, now = Date.now()) {
  if (!order.device_bind_token_hash || !process.env.DEVICE_BINDING_SECRET) return null;
  const expires = now + ttl;
  return order.id + '.' + expires + '.' + signature(order, expires);
}

export function transferId(ticket, now = Date.now()) {
  const match = /^([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\.(\d{13})\.([\w-]{43})$/.exec(ticket);
  return match && +match[2] > now && +match[2] <= now + ttl ? match[1] : null;
}

export function validTransfer(order, ticket, now = Date.now()) {
  if (!order.device_bind_token_hash || !process.env.DEVICE_BINDING_SECRET || transferId(ticket, now) !== order.id) return false;
  const [, expires, supplied] = ticket.split('.');
  return timingSafeEqual(Buffer.from(signature(order, Number(expires))), Buffer.from(supplied));
}
