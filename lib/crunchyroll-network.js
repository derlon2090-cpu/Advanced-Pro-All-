import { createHmac, createPublicKey, timingSafeEqual, verify } from 'node:crypto';
import { isIP } from 'node:net';
import { normalizeNetworkCountry } from './network-country.js';
import { officialHosts, requestHost } from './host-routing.js';
import { portalNetworkPublicKey } from './portal-network-public-key.js';

const productionKey = createPublicKey({ key:Buffer.from(portalNetworkPublicKey,'base64'), format:'der', type:'spki' });

function vercelCountry(request) {
  return normalizeNetworkCountry(request.headers?.['x-vercel-ip-country']);
}

const publicPortalHosts = new Set(Object.values(officialHosts).filter(host => host !== officialHosts.admin));

export function requiresNetworkProof(request) {
  const override = process.env.CRUNCHYROLL_GEO_PROXY_REQUIRED;
  if (override === 'true' || override === 'false') return override === 'true';
  return process.env.VERCEL_ENV === 'production' && publicPortalHosts.has(requestHost(request));
}

// A configured upstream signs the host and its visitor geolocation.
export function crunchyrollNetwork(request, now = Date.now(), verificationKey = productionKey) {
  const headers = request.headers || {};
  const edgeCountry = vercelCountry(request);
  const assertion = headers['x-advpro-geo-assertion'];
  const signature = headers['x-advpro-geo-signature'];
  if (assertion !== undefined || signature !== undefined || requiresNetworkProof(request)) {
    const secret = process.env.CRUNCHYROLL_GEO_PROXY_SECRET || process.env.NETWORK_GEO_EDGE_SECRET;
    const host = typeof headers.host === 'string' ? headers.host.toLowerCase() : '';
    const modern = typeof assertion === 'string' &&
      /^v[23];(\d{13});([A-Z]{2}|T1);(verified|vpn|unknown);([0-9a-f:.]{0,45})$/i.exec(assertion);
    const proof = modern || (typeof assertion === 'string' && /^(\d{13})\.([A-Z]{2}|T1)\.(verified|vpn|unknown)$/.exec(assertion));
    if (host && proof && typeof signature === 'string' && Math.abs(now - Number(proof[1])) <= 30_000) {
      const signed = modern ? host + '\n' + request.method + '\n' + assertion : host + '\n' + assertion;
      const confirmed = assertion.startsWith('v3;')
        ? /^[a-f0-9]{128}$/.test(signature) && verify(null, Buffer.from(signed), verificationKey, Buffer.from(signature,'hex'))
        : Boolean(secret && /^[a-f0-9]{64}$/.test(signature) &&
          timingSafeEqual(createHmac('sha256', secret).update(signed).digest(), Buffer.from(signature,'hex')));
      if (confirmed) {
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

// On a proxied request Vercel geolocates the proxy hop. The signed visitor
// assertion attests a country only, so never pair it with the proxy's city.
export function visitorLocation(request) {
  const network=crunchyrollNetwork(request);
  let city='';
  if(network.country && network.source==='vercel'){
    try {
      city=decodeURIComponent(String(request.headers?.['x-vercel-ip-city']||'').slice(0,100))
        .replace(/[<>\r\n]/g,'').trim();
    } catch { /* Leave an invalid city unknown. */ }
  }
  return {country:network.country,city};
}
