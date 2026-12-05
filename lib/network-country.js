export function normalizeNetworkCountry(value) {
  const country = String(value || '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(country) && country !== 'XX' ? country : null;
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
