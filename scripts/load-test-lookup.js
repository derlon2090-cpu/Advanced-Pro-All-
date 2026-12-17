#!/usr/bin/env node
// Local, bounded smoke load. Example: node scripts/load-test-lookup.js http://localhost:3000 25 123456789
const [base='http://localhost:3000', countArg='25', orderNumber='123456789'] = process.argv.slice(2);
const count = Number(countArg);
if (!Number.isInteger(count) || count < 1 || count > 250 || !/^\d{1,30}$/.test(orderNumber)) {
  console.error('Usage: node scripts/load-test-lookup.js <base-url> <1..250> <numeric-order>');
  process.exit(2);
}
const target = new URL('/api/public/lookup', base);
const samples = await Promise.all(Array.from({length:count}, async () => {
  const started = performance.now();
  try {
    const response = await fetch(target, {method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({orderNumber}),signal:AbortSignal.timeout(10000)});
    return {status:String(response.status),ms:performance.now()-started};
  } catch { return {status:'network_error',ms:performance.now()-started}; }
}));
const statuses = Object.fromEntries([...new Set(samples.map(sample=>sample.status))].sort().map(status=>
  [status,samples.filter(sample=>sample.status===status).length]));
const latencies=samples.map(sample=>sample.ms).sort((a,b)=>a-b);
const percentile=p=>Math.round(latencies[Math.ceil(latencies.length*p)-1]);
console.log(JSON.stringify({requests:count,statuses,p50_ms:percentile(.5),p95_ms:percentile(.95),p99_ms:percentile(.99)},null,2));
