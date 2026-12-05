const proofHeader = 'x-advpro-network-geo';
const signatureHeader = 'x-advpro-network-geo-signature';
const encoder = new TextEncoder();

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const headers = new Headers(request.headers);
    headers.delete(proofHeader);
    headers.delete(signatureHeader);

    const secret = env.NETWORK_GEO_EDGE_SECRET;
    const country = request.cf?.country;
    if (url.hostname === 'anime.advpro.app' && secret?.length >= 32 && /^[A-Z]{2}$/.test(country || '')) {
      const payload = encodeURIComponent(JSON.stringify({
        host: url.hostname,
        method: request.method,
        timestamp: Date.now(),
        country,
        city: String(request.cf?.city || '').slice(0, 100),
      }));
      const key = await crypto.subtle.importKey('raw', encoder.encode(secret),
        { name:'HMAC', hash:'SHA-256' }, false, ['sign']);
      const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
      headers.set(proofHeader, payload);
      headers.set(signatureHeader, Array.from(new Uint8Array(signature),
        byte => byte.toString(16).padStart(2, '0')).join(''));
    }
    return fetch(new Request(request, { headers, redirect:'manual' }));
  },
};
