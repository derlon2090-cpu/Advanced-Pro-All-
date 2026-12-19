const encoder = new TextEncoder();
export const refPattern = /^[A-HJ-NP-Z2-9]{7}$/;
const ttl = 604800000;
const join = (...parts) => new Uint8Array(parts.flatMap(x => Array.from(new Uint8Array(x))));
async function keys(secret) {
  const material = await crypto.subtle.importKey('raw', encoder.encode(secret), 'HKDF', false, ['deriveBits']);
  const bytes = new Uint8Array(await crypto.subtle.deriveBits({name:'HKDF', hash:'SHA-256',
    salt:encoder.encode('advpro_ref'), info:encoder.encode('v1')}, material, 512));
  return Promise.all([
    crypto.subtle.importKey('raw',bytes.slice(0,32),'AES-GCM',false,['encrypt','decrypt']),
    crypto.subtle.importKey('raw',bytes.slice(32),{name:'HMAC',hash:'SHA-256'},false,['sign','verify'])
  ]);
}
export async function sealReferral(code,secret,clicked=Date.now()) {
  if (!secret || !refPattern.test(code)) throw Error('Invalid referral');
  const [key,mac] = await keys(secret), iv=crypto.getRandomValues(new Uint8Array(12));
  const body=join(iv,await crypto.subtle.encrypt({name:'AES-GCM',iv},key,encoder.encode(JSON.stringify([code,clicked]))));
  return btoa(String.fromCharCode(...join(body,await crypto.subtle.sign('HMAC',mac,body))))
    .replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
}
export async function readReferral(cookie,secret) {
  const value=/(?:^|;\s*)advpro_ref=([\w-]{80,160})(?:;|$)/.exec(cookie || '')?.[1];
  if (!value || !secret) return null;
  try {
    const bytes=Uint8Array.from(atob(value.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0));
    const [key,mac]=await keys(secret), body=bytes.slice(0,-32);
    if (!await crypto.subtle.verify('HMAC',mac,bytes.slice(-32),body)) return null;
    const [code,clicked]=JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt(
      {name:'AES-GCM',iv:body.slice(0,12)},key,body.slice(12))));
    const age=Date.now()-clicked;
    return refPattern.test(code) && Number.isSafeInteger(clicked) && age>=0 && age<ttl ? {code,clicked} : null;
  } catch { return null; }
}
export const referralCookie = value => 'advpro_ref='+value+'; Path=/; Domain=advpro.app; HttpOnly; Secure; SameSite=Lax; Max-Age='+(value?604800:0);
