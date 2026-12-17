const base = process.argv[2] || process.env.SMOKE_BASE_URL;
if (!base) throw new Error('Pass the deployed portal URL as the first argument or SMOKE_BASE_URL');
const origin = new URL(base).origin;

async function check(path, expected, options={}) {
  const started=performance.now();
  const response = await fetch(new URL(path, origin), { redirect:'manual', signal:AbortSignal.timeout(10000), ...options });
  const elapsed=Math.round(performance.now()-started);
  if (response.status >= 500) throw new Error(`${path}: server error ${response.status}`);
  if (expected != null && response.status !== expected) throw new Error(`${path}: expected ${expected}, got ${response.status}`);
  if (path.startsWith('/definitely-not-a-real-page-') && elapsed>5000) throw new Error(`${path}: 404 took ${elapsed} ms`);
  const cache = response.headers.get('cache-control') || '';
  const referrer = response.headers.get('referrer-policy') || '';
  if (!cache.includes('no-store')) throw new Error(`${path}: missing no-store`);
  if (referrer !== 'no-referrer') throw new Error(`${path}: missing no-referrer`);
  console.log(`${path}: ${response.status}, ${elapsed} ms, headers OK`);
}

await check('/api/health', 200);
await check('/definitely-not-a-real-page-' + Date.now(), 404);
await check('/api/public/lookup', 400, {method:'POST',headers:{'content-type':'application/json',origin},body:JSON.stringify({orderNumber:'invalid-smoke-value'})});
