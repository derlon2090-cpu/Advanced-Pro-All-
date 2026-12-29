import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { validateOtpProof } from '../lib/otp-proof.js';
import { publicOtp } from '../lib/otp-gate.js';

test('every confirmed state returns only the login notice, never a code or reset state',()=>{
  const notice={confirmed_at:'2026-12-21T13:08:00Z',reported_device_os:'iOS',reported_location:'الرياض'};
  for(const status of ['login_confirmed','login_confirmed_final','login_confirmed_reset_available','login_confirmed_reset_unavailable']){
    assert.deepEqual(publicOtp({...notice,status,otp_code:'123456',reset_login_used:true,remaining:2,quota:3,
      message:'تصفير',login_grant_until:'tomorrow'}),{...notice,status:'login_confirmed'});
  }
  for(const status of ['ready_primary','revealed','waiting','login_confirmed_invalid','blocked_device_mismatch','confirmation_timeout']){
    assert.notEqual(publicOtp({status}).status,'login_confirmed');
  }
});

const data = (mime, bytes) => `data:${mime};base64,${bytes.toString('base64')}`;
const jpeg = Buffer.concat([Buffer.from([255,216,255,224]),Buffer.alloc(24),Buffer.from([255,217])]);
const png = Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),Buffer.alloc(24)]);
const webp = Buffer.concat([Buffer.from('RIFF'),Buffer.alloc(4),Buffer.from('WEBP'),Buffer.alloc(24)]);

test('OTP reset proof is mandatory and limited to matching image signatures', () => {
  assert.deepEqual(validateOtpProof(),{ok:false,status:400,code:'PROOF_IMAGE_REQUIRED'});
  for (const [mime,bytes] of [['image/jpeg',jpeg],['image/png',png],['image/webp',webp]]) {
    const checked=validateOtpProof(data(mime,bytes));
    assert.equal(checked.ok,true,mime);
    assert.equal(checked.mime,mime);
    assert.match(checked.hash,/^[a-f0-9]{64}$/);
  }
  for (const value of [data('image/svg+xml',Buffer.from('<svg/>')),data('application/pdf',Buffer.from('%PDF-1.7')),data('image/png',Buffer.from('not an image at all')),data('image/jpeg',png)])
    assert.equal(validateOtpProof(value).code,'INVALID_PROOF_IMAGE');
  assert.equal(validateOtpProof(data('image/png',Buffer.concat([png,Buffer.alloc(1024*1024)]))).code,'IMAGE_TOO_LARGE');
});

test('the confirmation replaces all public reset controls', async () => {
  const [client,portal,admin,track]=await Promise.all([
    readFile(new URL('../lib/otp-client.js',import.meta.url),'utf8'),
    readFile(new URL('../ui/crunchyroll-portal.html',import.meta.url),'utf8'),
    readFile(new URL('../ui/admin-dashboard.html',import.meta.url),'utf8'),
    readFile(new URL('../api/public/track.js',import.meta.url),'utf8'),
  ]);
  assert.doesNotMatch(portal,/data-proof-input|data-reset-submit|data-reset-form/);
  assert.doesNotMatch(client,/reset_pending|reset_form|submit-otp-reset/);
  assert.match(client,/addReportButton/);
  assert.doesNotMatch(track,/rpc\/submit_proof_reset/);
  assert.match(admin,/grant_login/);
  assert.match(admin,/logout_link/);
});

test('Crunchyroll reset submission reaches the manual compensation queue once with a server timestamp',async t=>{
  const {PGlite}=await import('@electric-sql/pglite');
  const pg=new PGlite();
  t.after(()=>pg.close());
  const migration=async name=>readFile(new URL('../supabase/migrations/'+name,import.meta.url),'utf8');
  const base=await migration('020_customer_reputation_and_compensation.sql');
  const proof=await migration('20261220210000_otp_reset_proof.sql');
  await pg.exec(`
    create table orders(id uuid primary key, primary_login_used boolean, reset_login_used boolean,
      vault_frozen boolean,payment_status text,expires_at timestamptz,status text);
    create table email_accounts(id uuid primary key);
    create table audit_logs(actor_type text,action text,entity_type text,entity_id uuid,metadata jsonb);
    ${base.slice(0,base.indexOf(');')+2)}
    alter table compensation_requests add column evidence_image_hash text;
    ${proof.slice(proof.indexOf('alter table'),proof.indexOf('create or replace function public.resolve_otp_reset_request'))}
  `);
  const id='00000000-0000-4000-8000-000000000001';
  await pg.query("insert into orders values ($1,true,false,false,'paid',now()+interval '1 day','active')",[id]);
  for(let i=0;i<2;i++){
    const {rows}=await pg.query("select submit_otp_reset_request($1,'proof','image/png','hash','mobile','os','0500000000') as ticket",[id]);
    assert.equal(rows[0].ticket.status,'pending_admin');
  }
  const {rows}=await pg.query("select * from compensation_requests where order_id=$1 and created_at between now()-interval '1 minute' and now()",[id]);
  assert.equal(rows.length,1);
  assert.equal(rows[0].ticket_category,'otp_device_reset');
  assert.equal(rows[0].status,'submitted');
  assert.equal(rows[0].review_mode,'manual_review');
});
