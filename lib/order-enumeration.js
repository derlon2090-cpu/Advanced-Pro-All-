import { createHmac } from 'node:crypto';

const secret = () => process.env.DEVICE_DNA_SECRET || process.env.ENCRYPTION_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || 'advpro-rate-limit';
const digest = value => createHmac('sha256', secret()).update(String(value)).digest('hex');
const clientIp = request => String(request.headers?.['x-forwarded-for'] || request.headers?.['x-real-ip'] || 'unknown').split(',')[0].trim().slice(0,128);

export async function enforceOrderEnumeration({ request, response, db, orderNumber }) {
  const orderHash = digest(`order:${orderNumber}`);
  const anchor = String(request.body?.lookupAnchor || request.headers?.['x-lookup-anchor'] || '').trim();
  const preauth=String(request.headers?.cookie||'').split(';').map(part=>part.trim())
    .find(part=>part.startsWith('advpro_public_preauth='));
  const session=preauth||(/^[a-zA-Z0-9_-]{16,96}$/.test(anchor)?anchor:'no-session');
  const keys = [digest(`ip:${clientIp(request)}:order:${orderHash}:session:${session}`)];
  // Count distinct order guesses within one verified browser session while
  // keeping a shared NAT address from penalizing unrelated customers.
  if (session!=='no-session') keys.push(digest(`browser:${session}`));
  for (const key of keys) {
    const result = await db('rpc/check_order_enumeration_limit', { method:'POST', body:JSON.stringify({ p_key_hash:key, p_order_hash:orderHash }) });
    if (!result.ok) continue;
    const state = (await result.json())[0];
    if (state && state.allowed === false) {
      const seconds = Math.max(1, Math.ceil((new Date(state.blocked_until) - Date.now()) / 1000));
      response.status(429).setHeader('Retry-After', String(seconds)).json({ code:'ORDER_ENUMERATION_BLOCKED', message:'تم إيقاف الاستعلام مؤقتًا لمدة 30 دقيقة لحماية أرقام الطلبات من التخمين.' });
      return false;
    }
  }
  return true;
}
