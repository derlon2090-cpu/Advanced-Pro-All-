const base = process.argv[2] || process.env.SMOKE_BASE_URL;
if (!base) throw new Error('Pass the deployed portal URL as the first argument or SMOKE_BASE_URL');
const origin = new URL(base).origin;

async function check(path, expected) {
  const response = await fetch(new URL(path, origin), { redirect:'manual', signal:AbortSignal.timeout(10000) });
  if (response.status >= 500) throw new Error(`${path}: server error ${response.status}`);
  if (response.status !== expected) throw new Error(`${path}: expected ${expected}, got ${response.status}`);
  const cache = response.headers.get('cache-control') || '';
  const referrer = response.headers.get('referrer-policy') || '';
  if (!cache.includes('no-store')) throw new Error(`${path}: missing no-store`);
  if (referrer !== 'no-referrer') throw new Error(`${path}: missing no-referrer`);
  console.log(`${path}: ${response.status}, headers OK`);
}

await check('/api/health', 200);
await check('/definitely-not-a-real-page-' + Date.now(), 404);
