import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { syncSallaReviews } from '../lib/salla-review-sync.js';
import webhook from '../api/webhooks/salla.js';

function setup(t) {
  t.mock.method(Date,'now',()=>Date.parse('2026-12-30T02:00:00Z'));
  const env = {SALLA_MERCHANT_ID:'801', SALLA_WEBHOOK_SECRET:'test-secret', SALLA_REVIEW_ACCESS_TOKEN:'test-only',
    SUPABASE_URL:'https://db.invalid', SUPABASE_SERVICE_ROLE_KEY:'test-key'};
  const old = {...process.env};
  Object.assign(process.env, env);
  t.after(()=>{for (const key in env) if (old[key] == null) delete process.env[key]; else process.env[key] = old[key]});
  const mock = {writes:[], log:new Map(), calls:[], data:[], details:new Map()};
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const {pathname,searchParams,hostname} = new URL(url);
    mock.calls.push(pathname);
    if (hostname === 'db.invalid') {
      if (opts.method === 'POST') {
        const row = JSON.parse(opts.body);
        mock.log.set(row.dedupe_key,row);
        return new Response(null,{status:204});
      }
      return Response.json([...mock.log.values()].filter(r=>searchParams.get('dedupe_key')?.includes(r.dedupe_key)));
    }
    assert.equal(hostname, 'api.salla.dev');
    if (pathname.endsWith('/feedbacks')) {
      assert.ok(searchParams.get('start_date'));
      const page = Number(searchParams.get('page'));
      return Response.json({data:page === 1 ? mock.data : mock.second, pagination:{totalPages:mock.second?2:1}});
    }
    const id = Number(pathname.split('/').pop());
    const row = mock.details.get(id) || mock.data.find(r=>r.id===id);
    if (opts.method === 'PUT') {
      assert.deepEqual(JSON.parse(opts.body),{is_published:false});
      mock.writes.push(id);
      if (mock.denied) return Response.json({success:false},{status:403});
      return Response.json({data:{...row,is_published:!!mock.uncertain}});
    }
    return Response.json({data:row});
  });
  return mock;
}

const item=(id,rating,more={})=>({id,rating,type:'product',is_published:true,created_at:'2026-12-30 04:55:00',...more});
const run=()=>syncSallaReviews({merchant:801});
const send=(data,extra={},sign=true)=>{
  const body=JSON.stringify({merchant:801,event:'review.added',data,...extra});
  const signature=createHmac('sha256','test-secret').update(body).digest('hex');
  return webhook.fetch(new Request('https://example.test/api/webhooks/salla',{method:'POST',body,
    headers:{'x-salla-signature':sign?signature:'invalid'}}));
};

test('scans multiple pages, filters by type, age and rating, verifies details and deduplicates', async t=>{
  const m=setup(t);
  m.data=[item(1,1),item(2,'2',{type:'shipping'}),item(3,3,{type:'store'}),item(4,4),item(5,5),
    item(6,0),item(7,null),item(8,1,{type:'ask'}),item(9,1,{created_at:'2026-12-28 19:00:00'}),
    item(10,2,{is_published:false}),item(11,1),item(12,2),item(13,2,{created_at:null}),item(14,[2])];
  m.details.set(11,item(11,5));
  m.details.set(12,item(49,2));
  m.second=[item(15,1,{type:'rating'})];
  m.details.set(15,m.second[0]);
  assert.equal((await run()).status,200);
  assert.equal((await run()).status,200);
  assert.deepEqual(m.writes,[1,2,3,4,15]);
  assert.equal(m.log.get('salla-review:801:4').severity,'success');
  assert.equal(m.log.get('salla-review:801:10').severity,'success');
});

test('signed webhook rejects foreign stores, test events and spoofed signatures before access', async t=>{
  const m=setup(t);
  assert.equal((await send({id:1},{},false)).status,401);
  assert.equal((await send({id:1},{merchant:5})).status,403);
  assert.equal((await send({id:1},{is_test:true})).status,200);
  assert.deepEqual(m.calls,[]);
  m.data=[item(10,5),item(11,4)];
  assert.equal((await send({id:10,rating:1})).status,200);
  assert.deepEqual(m.writes,[]);
  assert.equal((await send({product:{id:111},order:{id:12},type:'rating',rating:'1'})).status,200);
  assert.deepEqual(m.writes,[11]);
  assert.equal((await send({feedback_id:11})).status,200);
  assert.deepEqual(m.writes,[11]);
});

test('denied or unconfirmed unpublishing remains retryable and never reports success', async t=>{
  const m=setup(t);
  m.data=[item(27,4)];
  m.denied=true;
  assert.equal((await run()).status,503);
  assert.match(m.log.get('salla-review:801:status').message,/reviews.read_write/);
  m.denied=false; m.uncertain=true;
  assert.equal((await run()).status,503);
  const warning=m.log.get('salla-review:801:27');
  assert.equal(warning.severity,'warning');
  assert.equal(warning.action_tab,'reviews');
  assert.equal(warning.is_read,false);
  warning.is_read=true;
  warning.read_at=new Date().toISOString();
  assert.equal((await run()).status,503);
  assert.equal(m.log.get('salla-review:801:27').is_read,true);
  m.uncertain=false;
  assert.equal((await run()).status,200);
  const result=m.log.get('salla-review:801:27');
  assert.equal(result.severity,'success');
  assert.equal(result.is_read,false);
  assert.equal(result.read_at,null);
  assert.match(result.message,/تم إلغاء نشر/);
});

test('dedicated product webhook never replaces order subscriptions or authorizes order events', async t=>{
  const m=setup(t);
  let header, subscriptions=0;
  const env = process.env.VERCEL_ENV;
  process.env.VERCEL_ENV='production';
  t.after(()=>env===undefined ? delete process.env.VERCEL_ENV : process.env.VERCEL_ENV=env);
  const orig=globalThis.fetch;
  const api=async (url,opts)=>{
    const path = new URL(url).pathname;
    if (path.endsWith('/webhooks')) return Response.json({data:[{url:'https://advpro.app/api/webhooks/salla',event:'order.created'}]});
    if (path.endsWith('/webhooks/subscribe')) {
      const body=JSON.parse(opts.body);
      assert.equal(body.url,'https://advpro.app/api/webhooks/salla-reviews');
      assert.equal(body.event,'review.added');
      header=body.headers[0];
      subscriptions++;
      return Response.json({data:body});
    }
    return orig(url,opts);
  };
  t.mock.method(globalThis,'fetch',api);
  await syncSallaReviews({merchant:801,accessToken:'example'});
  await syncSallaReviews({merchant:801,accessToken:'example'});
  assert.equal(subscriptions,1);
  assert.notEqual(header.value,process.env.SALLA_WEBHOOK_SECRET);
  const submit=event=>webhook.fetch(new Request('https://example.test/api/webhooks/salla?_route=review-event',{
    method:'POST',headers:{[header.key]:header.value},body:JSON.stringify({event,merchant:801,data:{id:25}}),
  }));
  m.data=[item(25,2)];
  assert.equal((await submit('order.created')).status,403);
  assert.equal((await submit('app.store.authorize')).status,403);
  assert.equal((await submit('review.added')).status,200);
  assert.deepEqual(m.writes,[25]);
});

test('rechecks four stars logged before the policy changed, once', async t=>{
  const m=setup(t);
  m.data=[item(41,4),item(51,5)];
  for (const id of [41,51]) {
    const dedupe_key='salla-review:801:'+id;
    m.log.set(dedupe_key,{dedupe_key,severity:'info'});
  }
  await run();
  await run();
  assert.deepEqual(m.writes,[41]);
});

test('a previously logged four-star review missing from the list is verified directly',async t=>{
  const m=setup(t);
  const dedupe_key='salla-review:801:41';
  m.log.set(dedupe_key,{dedupe_key,severity:'info'});
  m.details.set(41,item(41,4));
  const orig=globalThis.fetch;
  t.mock.method(globalThis,'fetch',async (url,opts)=>{
    if(new URL(url).searchParams.get('title'))return Response.json([{dedupe_key}]);
    return orig(url,opts);
  });
  assert.equal((await run()).status,200);
  assert.deepEqual(m.writes,[41]);
  assert.equal(m.log.get(dedupe_key).severity,'success');
});
