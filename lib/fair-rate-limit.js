import { createHash } from 'node:crypto';

const ip = request => String(request.headers?.['x-forwarded-for'] || request.headers?.['x-real-ip'] || 'unknown')
  .split(',')[0].trim().slice(0,128);

export function allowScopedRate(buckets, request, { scope='', limit, windowMs=60_000, globalLimit=300 }) {
  const body=request.body||{}, headers=request.headers||{};
  const order=String(body.token||request.query?.token||body.orderNumber||body.order_number||body.tracking_token||'anonymous').slice(0,128);
  const preauth=String(headers.cookie||'').split(';').map(part=>part.trim()).find(part=>part.startsWith('advpro_public_preauth='));
  const session=String(headers['x-device-bind-anchor']||preauth||body.lookupAnchor||headers['x-lookup-anchor']||headers.cookie||'no-session').slice(0,256);
  const digest=createHash('sha256').update(JSON.stringify([order,session])).digest('hex');
  const now=Date.now(), base=ip(request), globalKey=`global:${base}`, key=`${base}:${scope}:${digest}`;
  const globalRecent=(buckets.get(globalKey)||[]).filter(time=>now-time<60_000);
  const recent=(buckets.get(key)||[]).filter(time=>now-time<windowMs);
  if(globalRecent.length>=globalLimit||recent.length>=limit){buckets.set(globalKey,globalRecent);buckets.set(key,recent);return false;}
  globalRecent.push(now);recent.push(now);buckets.set(globalKey,globalRecent);buckets.set(key,recent);
  return true;
}
