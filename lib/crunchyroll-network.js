import { createHmac, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { normalizeNetworkCountry } from './network-country.js';

function vercelCountry(request) {
  return normalizeNetworkCountry(request.headers?.['x-vercel-ip-country']);
}

// A configured upstream signs the host and its visitor geolocation.
export function crunchyrollNetwork(request, now = Date.now()) {
  const headers = request.headers || {};
  const edgeCountry = vercelCountry(request);
  const assertion = headers['x-advpro-geo-assertion'];
  const signature = headers['x-advpro-geo-signature'];
  if (assertion !== undefined || signature !== undefined || process.env.CRUNCHYROLL_GEO_PROXY_REQUIRED === 'true') {
    const secret = process.env.CRUNCHYROLL_GEO_PROXY_SECRET || process.env.NETWORK_GEO_EDGE_SECRET;
    const host = typeof headers.host === 'string' ? headers.host.toLowerCase() : '';
    const modern = typeof assertion === 'string' &&
      /^v2;(\d{13});([A-Z]{2}|T1);(verified|vpn|unknown);([0-9a-f:.]{0,45})$/i.exec(assertion);
    const proof = modern || (typeof assertion === 'string' && /^(\d{13})\.([A-Z]{2}|T1)\.(verified|vpn|unknown)$/.exec(assertion));
    if (secret && host && proof && typeof signature === 'string' && /^[a-f0-9]{64}$/.test(signature) &&
        Math.abs(now - Number(proof[1])) <= 30_000) {
      const signed = modern ? host + '\n' + request.method + '\n' + assertion : host + '\n' + assertion;
      const expected = createHmac('sha256', secret).update(signed).digest();
      if (timingSafeEqual(expected, Buffer.from(signature, 'hex'))) {
        const country = normalizeNetworkCountry(proof[2]);
        const risk = proof[3] !== 'verified' || !country;
        const clientIp = modern && isIP(proof[4]) ? proof[4] : null;
        return { country: risk ? null : country, edgeCountry, source: 'verified_proxy', risk, clientIp };
      }
    }
    return { country: null, edgeCountry, source: 'unverified_proxy', risk: true };
  }
  return { country: edgeCountry, edgeCountry, source: 'vercel', risk: !edgeCountry };
}

export function crunchyrollCountryStatus(network, registeredCountry) {
  const registered = normalizeNetworkCountry(registeredCountry);
  if (!registered || network.risk || !network.country) return 'unavailable';
  return network.country === registered ? 'matched' : 'mismatch';
}
