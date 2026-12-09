export function normalizeNetworkCountry(value) {
  const country = String(value || '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(country) && !['XX', 'ZZ'].includes(country) ? country : null;
}

export async function fetchNetworkCountry() {
  try {
    const response = await fetch('/cdn-cgi/trace', {
      cache: 'no-store', signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return null;
    const trace = await response.text();
    return normalizeNetworkCountry(trace.match(/^loc=([^\r\n]+)$/m)?.[1]);
  } catch { return null; }
}

export function networkCountryName(country) {
  try { return new Intl.DisplayNames(['ar'], { type: 'region' }).of(country); }
  catch { return country; }
}

const countryAccents = new Map(Object.entries({
  SA: '#35c46b', BR: '#35c46b', PK: '#35c46b', BD: '#35c46b', NG: '#35c46b', IR: '#35c46b', MX: '#35c46b',
  FR: '#739dff', US: '#739dff', GB: '#739dff', AU: '#739dff', NZ: '#739dff', SE: '#739dff', GR: '#739dff', FI: '#739dff', AR: '#93c5fd',
  BH: '#f87171', CA: '#f87171', CH: '#f87171', CN: '#f87171', DK: '#f87171', JP: '#f87171', MA: '#f87171', NO: '#f87171', PL: '#f87171', TR: '#f87171', TN: '#f87171',
  DE: '#facc63', BE: '#facc63', ES: '#facc63', UA: '#facc63', CO: '#facc63',
  IN: '#fb923c', IE: '#fb923c', NL: '#fb923c',
  QA: '#db80ac', AE: '#4ade80', KW: '#4ade80', OM: '#f87171', JO: '#f87171', EG: '#f87171',
}));

export function networkCountryBadge(value) {
  const country = normalizeNetworkCountry(value);
  if (!country) return { flag: '🌐', name: null, accent: null };
  const flag = String.fromCodePoint(...Array.from(country, letter => 0x1F1E6 + letter.charCodeAt(0) - 65));
  return { flag, name: country === 'SA' ? 'السعودية' : networkCountryName(country), accent: countryAccents.get(country) || null };
}
