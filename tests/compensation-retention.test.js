import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
import sharp from 'sharp';
import {backfillEvidence} from '../lib/evidence-retention.js';
import {evidencePhash} from '../lib/evidence-hash.js';

const sql=await readFile(new URL('../supabase/migrations/20261230070000_compensation_evidence_retention.sql',import.meta.url),'utf8');
const sha=value=>createHash('sha256').update(value).digest('hex');
const bytes=await sharp({create:{width:120,height:90,channels:3,background:'#f15b29'}}).png().toBuffer();
const image='data:image/png;base64,'+bytes.toString('base64');
const bits='10'.repeat(32);
const scheduler=`
  create schema cron;
  create schema net;
  create table cron.jobs(name text primary key, spec text, command text);
  create function cron.schedule(text,text,text) returns void language sql as $$
    insert into cron.jobs values($1,$2,$3) on conflict(name) do update set spec=excluded.spec, command=excluded.command
  $$;
  create table net.sent(url text,headers jsonb,body jsonb);
  create function net.http_post(url text,headers jsonb,body jsonb,timeout_milliseconds int)
    returns void language sql as $$insert into net.sent values($1,$2,$3)$$;
`;
const setup=`
  create role anon;
  create role authenticated;
  create role service_role;
  create table orders(id uuid primary key);
  create table compensation_requests (
    id uuid primary key default gen_random_uuid(), order_id uuid not null references orders on delete cascade,
    status text not null default 'submitted', created_at timestamptz default now()-interval '100 days',
    reviewed_at timestamptz, reset_status text,reset_approved_expires_at timestamptz,
    evidence_image_url text,proof_image_data text,proof_image_mime text,evidence_image_hash text,
    evidence_image_phash bit(64),ticket_category text default 'compensation',reason text default 'other',
    customer_note text,review_mode text default 'auto_approved',decision_reason text);
  create table customer_evidence_logs (id bigint generated always as identity,order_id uuid,source_ref text,
    event_type text,device_info jsonb);
  create function record_customer_evidence(uuid,text,text,text,jsonb,text,text,boolean,text,timestamptz)
    returns void language sql as $$insert into customer_evidence_logs(order_id,source_ref,event_type,device_info) values($1,$9,$2,$5)$$;
  create function proof_evidence() returns trigger language plpgsql as $$
  begin
    if new.ticket_category='otp_device_reset' then new.evidence_image_phash:=nullif(current_setting('proof.phash',true),'')::bit(64); end if;
    return new;
  end $$;
  create trigger proof_evidence before insert on compensation_requests for each row execute function proof_evidence();
`;
const install=async t=>{
  const pg=new PGlite();
  t.after(()=>pg.close());
  // The full application test suite also applies every migration on a bare
  // PostgreSQL instance. Exercise this path before adding the scheduling stubs.
  await pg.exec(setup);
  await pg.exec(sql);
  assert.equal((await pg.query("select to_regnamespace('cron') is null as bare")).rows[0].bare,true);
  await pg.exec(scheduler);
  await pg.exec(sql);
  await pg.exec(sql);
  await pg.exec(`
    create trigger capture_compensation_evidence after insert on compensation_requests
        for each row execute function capture_compensation_evidence();
    create trigger customer_evidence_immutable before update or delete on customer_evidence_logs
        for each row execute function customer_evidence_immutable();`);
  const rows=async(s,p=[])=>(await pg.query(s,p)).rows;
  const one=async(s,p=[])=>(await rows(s,p))[0];
  const put=async({status='approved',age=61,reset=null,expiry=-1,hash=sha(randomUUID()),phash=bits,url=image}={})=>{
    const orderId=randomUUID();
    await pg.query('insert into orders values($1)',[orderId]);
    return one(`insert into compensation_requests(order_id,status,reviewed_at,ticket_category,reset_status,
      reset_approved_expires_at,evidence_image_hash,evidence_image_phash,evidence_image_url,proof_image_data,proof_image_mime)
      values ($1,$2,now()-$3::int*interval '1 day',$4,$5,now()+$6::int*interval '1 day',$7,$8,$9,$10,$11)
      returning *`,[orderId,status,age,reset?'otp_device_reset':'compensation',reset,expiry,hash,phash,
        reset?null:url,reset?url:null,reset?'image/png':null]);
  };
  return {pg,put,rows,one};
};
test('only fully fingerprinted, closed proof past 60 days is removed, including a historical log copy',async t=>{
  const {pg,put,rows,one}=await install(t);
  assert.equal((await rows('select * from cron.jobs')).length,2);
  assert.equal((await one("select has_function_privilege('service_role','purge_closed_compensation_images()','EXECUTE') as privilege")).privilege,false);
  const closed=await put({age:60}),rejected=await put({status:'rejected'}),otp=await put({reset:'consumed'}),
        refused=await put({reset:'rejected',status:'rejected'}),expired=await put({reset:'approved_ready'});
  assert.equal(otp.evidence_image_phash,bits);
  for(const data of [{status:'submitted'},{age:59},{age:null},{phash:null},{hash:null},{hash:'bad'},
    {reset:'pending_admin'},{reset:'approved_ready',expiry:1},{status:'submitted',reset:'pending_admin'},
    {url:'https://example.org/image.png'}])await put(data);
  const again=await put();
  await pg.query("update compensation_requests set status='submitted' where id=$1",[again.id]);
  assert.equal((await one("select count(*)::int n from customer_evidence_logs where device_info ? 'evidence_image_url'")).n,0);
  await pg.query(`insert into customer_evidence_logs(order_id,source_ref,event_type,device_info)
    values($1,$2,'WARRANTY_TICKET_CREATED',$3)`,[closed.order_id,'compensation_requests:'+closed.id,
    JSON.stringify({evidence_image_hash:closed.evidence_image_hash,evidence_image_url:image,keep:'untouched'})]);
  const purge=async()=>(await one('select purge_closed_compensation_images() n')).n;
  assert.equal(await purge(),5);assert.equal(await purge(),0);
  const wiped=await rows('select * from compensation_requests where evidence_purged_at is not null');
  assert.equal(wiped.length,5);
  for(const original of [closed,rejected,otp,refused,expired]){
    const row=wiped.find(r=>r.id===original.id);
    for(const key of ['status','review_mode','order_id','reset_status','evidence_image_hash','evidence_image_phash'])
      assert.equal(row[key],original[key]);
    for(const key of ['proof_image_data','proof_image_mime','evidence_image_url'])assert.equal(row[key],null);
  }
  assert.deepEqual((await one("select device_info from customer_evidence_logs where device_info ? 'keep'")).device_info,
    {evidence_image_hash:closed.evidence_image_hash,keep:'untouched'});
  await assert.rejects(pg.exec("update customer_evidence_logs set device_info='{}'"),/append-only/);
  await assert.rejects(pg.exec('delete from customer_evidence_logs'),/append-only/);
  assert.equal((await one('select count(*)::int n from compensation_requests where evidence_image_url is not null or proof_image_data is not null')).n,11);
  await pg.query('delete from orders where id=$1',[closed.order_id]);
  await assert.rejects(put({hash:closed.evidence_image_hash,status:'submitted'}),/retained_evidence_reuse/);
  const near=await put({phash:'0'+bits.slice(1),status:'submitted'});
  assert.equal(near.review_mode,'manual_review');
  assert.equal(near.decision_reason,'similar_evidence_phash');
  const unrelated=await put({phash:'0'.repeat(64),status:'submitted'});
  assert.equal(unrelated.decision_reason,null);
  await pg.query('delete from orders where id=$1',[unrelated.order_id]);
  assert.deepEqual(await one('select * from retained_evidence_hashes where sha256=$1',[unrelated.evidence_image_hash]),
    {sha256:unrelated.evidence_image_hash,dhash:unrelated.evidence_image_phash});
});

test('one-use backfill is server-side, requires a matching source, and never returns a customer image',async t=>{
  const {pg,one,rows,put}=await install(t);
  const original=await put({phash:null,status:'submitted',hash:sha(bytes)});
  await pg.exec('select queue_missing_evidence_hashes();select queue_missing_evidence_hashes()');
  const calls=await rows('select * from net.sent');assert.equal(calls.length,1);
  const [{headers,body,url}]=calls;
  assert.deepEqual(body,{});assert.equal(url,'https://anime.advpro.app/api/cron?job=proof-fingerprints');
  const db=async(route,opts={})=>{
    const params=opts.body?JSON.parse(opts.body):{};
    if(route==='rpc/claim_evidence_hash_job')
      return Response.json((await one('select claim_evidence_hash_job($1) val',[params.p_token])).val);
    if(route==='rpc/complete_evidence_hash')
      return Response.json((await one('select complete_evidence_hash($1,$2,$3,$4) saved',
        [params.p_id,params.p_source_sha,params.p_sha,params.p_dhash])).saved);
    assert(route.includes('id=eq.'+original.id));
    return Response.json([original]);
  };
  const run=async h=>{
    const res={setHeader(){},status(n){this.n=n;return this},end(){return this.n},json(obj){return {status:this.n,...obj}}};
    return backfillEvidence({method:'POST',headers:h},res,db);
  };
  assert.equal(await run({}),404);
  assert.equal(await run({'x-proof-job':randomUUID()}),404);
  assert.deepEqual(await run(headers),{status:200,completed:1,pending:0});
  assert.equal(await run(headers),404);
  const updated=await one('select * from compensation_requests where id=$1',[original.id]);
  assert.equal(updated.evidence_image_url,image);assert.equal(updated.status,'submitted');
  assert.equal(updated.evidence_image_phash,await evidencePhash(bytes));
  assert.match(updated.evidence_image_phash,/^[01]{64}$/);
  assert.equal((await one('select purge_closed_compensation_images() n')).n,0);
  const changed=await put({phash:null,hash:sha(bytes)});
  assert.equal((await one('select complete_evidence_hash($1,$2,$3,$4) ok',[changed.id,sha('different'),sha(bytes),bits])).ok,false);
  assert.equal((await one('select complete_evidence_hash($1,$2,$3,$4) ok',[changed.id,sha(image),sha('mismatch'),bits])).ok,false);
  await pg.exec('select queue_missing_evidence_hashes()');
  const {token}=await one('select token from evidence_hash_job');
  await pg.exec("update evidence_hash_job set valid_until=now()-interval '1 second'");
  assert.equal(await run({'x-proof-job':token}),404);
});
