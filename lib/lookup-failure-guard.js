import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import { trustedClientIp } from './shared-rate-limit.js';
import { upstreamError } from './lookup-diagnostics.js';
export function lookupClientIp(request) {
  if (process.env.VERCEL || process.env.VERCEL_ENV === 'production') {
    return trustedClientIp(request) || 'unknown';
  }
  for (const value of [request.headers?.['cf-connecting-ip'], request.headers?.['x-forwarded-for'], request.headers?.['x-real-ip']]) {
    const first = String(value || '').split(',')[0].trim();
    if (isIP(first)) return first;
  }
  return 'unknown';
}

export function lookupAddressHashes(request) {
  const ip=lookupClientIp(request), secret=process.env.LOOKUP_GUARD_SECRET || process.env.DEVICE_BINDING_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!secret) return null;
  let prefix;
  if (isIP(ip)===4) prefix=ip.split('.').slice(0,3).join('.')+'.0/24';
  else if (isIP(ip)===6) {
    const [left,right='']=ip.toLowerCase().split('::');
    const a=left.split(':').filter(Boolean),z=right.split(':').filter(Boolean);
    prefix=[...a,...Array(Math.max(0,8-a.length-z.length)).fill('0'),...z].slice(0,4).join(':')+'/64';
  } else prefix='unknown';
  const hash=(scope,value)=>createHmac('sha256',secret).update(JSON.stringify([scope,value])).digest('hex');
  return { p_ip_hash:hash('lookup',ip),p_prefix_hash:hash('lookup-prefix',prefix) };
}

export async function lookupFailureGuard({ request, db, orderNumber, record=false }) {
  const hashes=lookupAddressHashes(request);
  if (!hashes) throw new Error('Lookup failure guard unavailable');
  const result=await db('rpc/check_lookup_failure_guard',{method:'POST',
    body:JSON.stringify({...hashes,p_number:orderNumber,p_record:record})});
  if (!result.ok) throw await upstreamError(result);
  return result.json();
}
