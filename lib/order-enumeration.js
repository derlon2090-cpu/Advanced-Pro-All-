import { createHmac } from 'node:crypto';
import { trustedClientIp } from './shared-rate-limit.js';

const secret = () => process.env.DEVICE_DNA_SECRET || process.env.ENCRYPTION_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || 'advpro-rate-limit';
const digest = value => createHmac('sha256', secret()).update(String(value)).digest('hex');

export async function enforceOrderEnumeration({ request, response, db, orderNumber }) {
  const orderHash = digest(`order:${orderNumber}`);
  const anchor = String(request.body?.lookupAnchor || request.headers?.['x-lookup-anchor'] || '').trim();
  const ip = trustedClientIp(request);
  if (!ip) {
    response.status(503).json({ message:'تعذر تشغيل حماية الاستعلام مؤقتًا.' });
    return false;
  }
  const keys = [digest(`ip:${ip}`)];
  if (/^[a-zA-Z0-9_-]{16,96}$/.test(anchor)) keys.push(digest(`browser:${anchor}`));
  for (const key of keys) {
    const result = await db('rpc/check_order_enumeration_limit', { method:'POST', body:JSON.stringify({ p_key_hash:key, p_order_hash:orderHash }) });
    if (!result.ok) {
      response.status(503).json({ message:'تعذر تشغيل حماية الاستعلام مؤقتًا.' });
      return false;
    }
    const state = (await result.json())[0];
    if (state && state.allowed === false) {
      const seconds = Math.max(1, Math.ceil((new Date(state.blocked_until) - Date.now()) / 1000));
      response.status(429).setHeader('Retry-After', String(seconds)).json({ code:'ORDER_ENUMERATION_BLOCKED', message:'تم إيقاف الاستعلام مؤقتًا لمدة 30 دقيقة لحماية أرقام الطلبات من التخمين.' });
      return false;
    }
  }
  return true;
}
