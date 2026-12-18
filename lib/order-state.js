const pending = ['pending','under_review','in_progress','processing','received','preparing','pending_salla_sync','awaiting_restock','تحت المراجعة'];
const complete = ['completed','delivered','active','follow_up_complete','تم التنفيذ'];
import { identifiedService, isCrunchyrollOrder } from './service-product.js';

export function awaitingFulfillment(order) {
  return pending.includes(String(order.salla_status || '').trim().toLowerCase());
}

export function orderState(order, now = Date.now()) {
  const local = String(order.status || '').trim().toLowerCase();
  const salla = String(order.salla_status || '').trim().toLowerCase();
  const statuses = [local, salla, order.payment_status];
  const refunded = statuses.some(s => ['refunded','مسترد'].includes(s));
  const cancelled = statuses.some(s => ['cancelled','canceled','ملغى'].includes(s));
  const expired = refunded || cancelled || statuses.includes('expired') || (!awaitingFulfillment(order) && Date.parse(order.expires_at) <= now);
  const held = ['failed','suspended','suspended_security','awaiting_restock','pending_salla_sync'].includes(local);
  const positiveDays = Number(order.days_remaining ?? order.remaining_days ?? 0) > 0;
  const activeDates = Boolean(order.activated_at || order.starts_at || Date.parse(order.expires_at) > now);
  const active = !expired && !held && !pending.includes(salla) &&
    (complete.includes(salla) || complete.includes(local) || (!pending.includes(local) && (activeDates || positiveDays)));
  const label = refunded ? 'مسترد' : cancelled ? 'ملغى' : expired ? 'منتهي' : active ? 'تم التنفيذ' : 'تحت المراجعة';
  const instant = identifiedService(order) === 'crunchyroll';
  return { active, expired, instant, label, cls:active ? 'active' : expired ? 'expired' : 'pending' };
}

export function serviceDestination(order, actions, token) {
  const service = identifiedService(order);
  if (!orderState(order).active || (!order.device_verified && !order.first_vault_ready) || !token || (order.portal_type === 'none' && !isCrunchyrollOrder(order)) || !['crunchyroll','chatgpt'].includes(service)) return '';
  const anime = service === 'crunchyroll';
  const base = anime ? actions.crunchyrollPortalUrl : actions.chatgptPortalUrl;
  const origin = anime ? 'https://anime.advpro.app' : 'https://gpt.advpro.app';
  if (base !== origin && base !== origin + '/') return '';
  return origin + '/' + encodeURIComponent(token);
}
