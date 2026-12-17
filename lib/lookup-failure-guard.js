import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import { trustedClientIp } from './shared-rate-limit.js';

export function lookupAddressHashes(request) {
  const ip=trustedClientIp(request), secret=process.env.DEVICE_BINDING_SECRET;
  if (!ip || !isIP(ip) || !secret) return null;
  let prefix;
  if (isIP(ip)===4) prefix=ip.split('.').slice(0,3).join('.')+'.0/24';
  else {
    const [left,right='']=ip.toLowerCase().split('::');
    const a=left.split(':').filter(Boolean),z=right.split(':').filter(Boolean);
    prefix=[...a,...Array(Math.max(0,8-a.length-z.length)).fill('0'),...z].slice(0,4).join(':')+'/64';
  }
  const hash=(scope,value)=>createHmac('sha256',secret).update(JSON.stringify([scope,value])).digest('hex');
  return { p_ip_hash:hash('lookup',ip),p_prefix_hash:hash('lookup-prefix',prefix) };
}

export async function lookupFailureGuard({ request, db, orderNumber, record=false }) {
  const hashes=lookupAddressHashes(request);
  if (!hashes) throw new Error('Missing trusted client IP');
  const result=await db('rpc/check_lookup_failure_guard',{method:'POST',
    body:JSON.stringify({...hashes,p_number:orderNumber,p_record:record})});
  if (!result.ok) throw new Error('Lookup failure guard unavailable');
  return result.json();
}
