import { officialHosts } from '../lib/host-routing.js';

const hosts = new Set(Object.values(officialHosts).filter(host => host !== officialHosts.admin));
const encoder = new TextEncoder();

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.protocol !== 'https:' || !hosts.has(url.hostname) || !url.pathname.startsWith('/api/public/')) {
      return new Response(null, { status:404 });
    }
    const privateKey = env.PORTAL_NETWORK_SIGNING_KEY;
    const secret = env.CRUNCHYROLL_GEO_PROXY_SECRET || env.NETWORK_GEO_EDGE_SECRET;
    if (!privateKey && (typeof secret !== 'string' || secret.length < 32)) {
      return new Response(null, { status:503, headers:{ 'cache-control':'no-store' } });
    }
    const detected = request.cf?.country;
    const country = /^(?:[A-Z]{2}|T1)$/.test(detected || '') ? detected : 'XX';
    const status = country === 'T1' ? 'vpn' : ['XX','ZZ'].includes(country) ? 'unknown' : 'verified';
    const address = request.headers.get('cf-connecting-ip') || '';
    const ip = /^[0-9a-f:.]{2,45}$/i.test(address) ? address : '';
    const timestamp = Date.now();
    const assertion = [privateKey ? 'v3' : 'v2', timestamp, country, status, ip].join(';');
    const key = privateKey
      ? await crypto.subtle.importKey('pkcs8', Uint8Array.from(atob(privateKey), char => char.charCodeAt(0)), 'Ed25519', false, ['sign'])
      : await crypto.subtle.importKey('raw', encoder.encode(secret), { name:'HMAC', hash:'SHA-256' }, false, ['sign']);
    const signature = await crypto.subtle.sign(privateKey ? 'Ed25519' : 'HMAC', key,
      encoder.encode(url.host + '\n' + request.method + '\n' + assertion));
    const headers = new Headers(request.headers);
    headers.set('x-advpro-geo-assertion', assertion);
    headers.set('x-advpro-geo-signature', Array.from(new Uint8Array(signature), byte => byte.toString(16).padStart(2, '0')).join(''));
    const origin = await fetch(new Request(request, { headers, redirect:'manual' }), { cache:'no-store' });
    if (url.pathname !== '/api/public/network-status') return origin;
    const proofResponse = new Response(origin.body, origin);
    proofResponse.headers.set('X-Advpro-Network-Edge', 'cloudflare');
    return proofResponse;
  },
};
