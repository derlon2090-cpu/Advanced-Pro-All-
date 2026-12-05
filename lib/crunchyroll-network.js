import { createHmac, timingSafeEqual } from 'node:crypto';

function countryCode(value) {
  const country = String(value || '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(country) && !['XX','ZZ'].includes(country) ? country : null;
}

// A configured upstream signs its own client geolocation after replacing inbound signal headers.
export function crunchyrollNetwork(request, now = Date.now()) {
  const headers = request.headers || {};
  const edgeCountry = countryCode(headers['x-vercel-ip-country']);
  const assertion = String(headers['x-advpro-geo-assertion'] || '');
  const signature = String(headers['x-advpro-geo-signature'] || '');
  const secret = process.env.CRUNCHYROLL_GEO_PROXY_SECRET;
  if (secret && assertion.length <= 160 && /^[a-f0-9]{64}$/.test(signature)) {
    const [timestamp, claimedCountry, classification, ...extra] = assertion.split('.');
    const epoch = Number(timestamp);
    const country = countryCode(claimedCountry);
    const host = String(headers.host || '').toLowerCase();
    const expected = createHmac('sha256', secret).update(host + '\n' + assertion).digest();
    if (extra.length === 0 && Number.isSafeInteger(epoch) && Math.abs(now - epoch) <= 30000 &&
        ['verified','vpn','unknown'].includes(classification) &&
        timingSafeEqual(expected, Buffer.from(signature, 'hex'))) {
      return { country, edgeCountry, source:'verified_proxy', risk:classification !== 'verified' || !country };
    }
  }
  const required = process.env.CRUNCHYROLL_GEO_PROXY_REQUIRED === 'true';
  return { country:required ? null : edgeCountry, edgeCountry, source:'vercel', risk:required || !edgeCountry };
}
