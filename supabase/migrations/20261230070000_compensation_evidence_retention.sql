-- Private evidence retention. The existing session-proof deployment uses
-- evidence_image_hash (SHA-256) and evidence_image_phash (64-bit dHash).
-- No customer image is removed during installation. Run from Supabase SQL Editor.
begin;
set local lock_timeout='5s';

alter table public.compensation_requests
  add column if not exists evidence_image_phash bit(64),
  add column if not exists evidence_purged_at timestamptz,
  add column if not exists evidence_hash_attempted_at timestamptz;

-- No order/customer reference or image. Survives ON DELETE CASCADE from orders.
create table if not exists public.retained_evidence_hashes (
  sha256 text primary key check (sha256 ~ '^[a-f0-9]{64}$'),
  dhash bit(64)
);
create table if not exists public.evidence_hash_job (
  singleton boolean primary key default true check (singleton),
  token uuid not null, valid_until timestamptz not null
);
alter table public.retained_evidence_hashes enable row level security;
alter table public.evidence_hash_job enable row level security;
revoke all on public.retained_evidence_hashes,public.evidence_hash_job from public,anon,authenticated,service_role;

create index if not exists compensation_proof_cleanup_due on public.compensation_requests(reviewed_at,id)
  where status in ('approved','rejected') and evidence_purged_at is null
  and (evidence_image_url is not null or proof_image_data is not null);
create index if not exists compensation_proof_missing_hash on public.compensation_requests(evidence_hash_attempted_at,created_at)
  where (evidence_image_hash is null or evidence_image_phash is null)
    and (evidence_image_url is not null or proof_image_data is not null);

-- Preserve the hash pair before removing the payload or cascading a ticket deletion.
create or replace function public.remember_compensation_proof() returns trigger
language plpgsql security definer set search_path=pg_catalog,public,pg_temp as $$
begin
  if old.evidence_image_hash ~ '^[0-9a-f]{64}$' then
    perform pg_advisory_xact_lock(79021357);
    insert into public.retained_evidence_hashes(sha256,dhash)
    values(old.evidence_image_hash,old.evidence_image_phash)
    on conflict (sha256) do update set dhash=excluded.dhash
    where retained_evidence_hashes.dhash is null and excluded.dhash is not null;
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end $$;
drop trigger if exists remember_compensation_proof on public.compensation_requests;
create trigger remember_compensation_proof before delete or update of evidence_purged_at on public.compensation_requests
  for each row execute function public.remember_compensation_proof();

-- Execute before proof_evidence. Direct links supply a server-computed dHash.
-- submit_proof_reset provides the same bits through a transaction-local setting.
create or replace function public.check_retained_evidence() returns trigger
language plpgsql security definer set search_path=pg_catalog,public,pg_temp as $$
declare bits bit(64);
begin
  if new.evidence_image_hash is null then return new; end if;
  bits:=new.evidence_image_phash;
  if tg_op='INSERT' and new.ticket_category='otp_device_reset' then
    if bits is not null then
      perform set_config('proof.phash',bits::text,true);
    else
      bits:=nullif(current_setting('proof.phash',true),'')::bit(64);
    end if;
  end if;
  perform pg_advisory_xact_lock(79021357);
  if tg_op='INSERT' and exists(select from public.retained_evidence_hashes where sha256=new.evidence_image_hash) then
    raise unique_violation using message='retained_evidence_reuse';
  end if;
  -- Similar screenshots can be legitimate. Keep the existing distance threshold,
  -- flag for review and never change a finished ticket's decision on backfill.
  if new.status='submitted' and bits is not null and exists(
    select from public.retained_evidence_hashes where dhash is not null and bit_count(dhash # bits)<=8
  ) then
    new.review_mode:='manual_review';
    new.decision_reason:=coalesce(new.decision_reason,'similar_evidence_phash');
  end if;
  return new;
end $$;
drop trigger if exists check_retained_evidence on public.compensation_requests;
create trigger check_retained_evidence before insert or update of evidence_image_phash on public.compensation_requests
  for each row execute function public.check_retained_evidence();

-- Keep a reference in the immutable timeline instead of copying the upload.
create or replace function public.capture_compensation_evidence()
returns trigger language plpgsql security definer set search_path=pg_catalog,public,pg_temp as $$
begin
  perform public.record_customer_evidence(new.order_id,'WARRANTY_TICKET_CREATED','فتح تذكرة ضمان أو تعويض',
    'سبب الطلب: '||new.reason||case when new.customer_note is null then '' else ' — '||new.customer_note end,
    jsonb_build_object('ticket_id',new.id,'evidence_image_hash',new.evidence_image_hash,'status',new.status),
    null,null,false,'compensation_requests:'||new.id,new.created_at);
  return new;
end $$;

-- A one-time job token only claims a small group of IDs. The API uses the
-- server role to read each image separately. It never receives image URLs to fetch.
create or replace function public.claim_evidence_hash_job(p_token uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public,pg_temp as $$
declare ids jsonb;
begin
  delete from public.evidence_hash_job where token=p_token and valid_until>now();
  if not found then return null; end if;
  with batch as (
    select id from public.compensation_requests
    where (evidence_image_hash is null or evidence_image_phash is null) and evidence_purged_at is null
      and (evidence_hash_attempted_at is null or evidence_hash_attempted_at<=now()-interval '24 hours')
      and (evidence_image_url like 'data:image/%' or proof_image_data like 'data:image/%')
    order by evidence_hash_attempted_at nulls first,created_at,id limit 8 for update skip locked
  ), claimed as (
    update public.compensation_requests t set evidence_hash_attempted_at=now()
      from batch where batch.id=t.id returning t.id
  )
  select coalesce(jsonb_agg(id),'[]'::jsonb) into ids from claimed;
  return ids;
end $$;

-- Do not attach a hash to an image changed during decoding. Compare the exact
-- inline string by its digest and leave existing fingerprint values intact.
create or replace function public.complete_evidence_hash(p_id uuid,p_source_sha text,p_sha text,p_dhash bit(64))
returns boolean language plpgsql security definer set search_path=pg_catalog,public,pg_temp as $$
begin
  if p_sha is null or p_sha !~ '^[0-9a-f]{64}$' or p_dhash is null then return false; end if;
  update public.compensation_requests set
    evidence_image_hash=coalesce(evidence_image_hash,p_sha),
    evidence_image_phash=coalesce(evidence_image_phash,p_dhash)
  where id=p_id and evidence_purged_at is null
    and (evidence_image_hash is null or evidence_image_phash is null)
    and (evidence_image_hash is null or evidence_image_hash=p_sha)
    and (evidence_image_phash is null or evidence_image_phash=p_dhash)
    and encode(sha256(convert_to(coalesce(proof_image_data,evidence_image_url),'UTF8')),'hex')=p_source_sha;
  return found;
end $$;

-- No UPDATE privilege is granted on the append-only timeline. Only the owner
-- running the cleanup may redact this exact key from a matching purged ticket.
create or replace function public.customer_evidence_immutable()
returns trigger language plpgsql set search_path=pg_catalog,public,pg_temp as $$
begin
  if tg_op='UPDATE' and current_user=pg_get_userbyid((select relowner from pg_class
      where oid='public.retained_evidence_hashes'::regclass)) and old.event_type='WARRANTY_TICKET_CREATED'
      and old.device_info->>'evidence_image_url' like 'data:image/%'
      and new.device_info=old.device_info-'evidence_image_url'
      and (to_jsonb(new)-'device_info')=(to_jsonb(old)-'device_info') then
    if exists(select from public.compensation_requests t
      where old.source_ref='compensation_requests:'||t.id and t.order_id=old.order_id
        and t.evidence_purged_at is not null and t.evidence_image_phash is not null
        and t.evidence_image_hash=old.device_info->>'evidence_image_hash') then
      return new;
    end if;
  end if;
  raise exception 'customer evidence is append-only';
end $$;

create or replace function public.purge_closed_compensation_images()
returns integer language plpgsql security definer set search_path=pg_catalog,public,pg_temp as $$
declare cleared integer;
begin
  if not pg_try_advisory_xact_lock(79021460) then return 0; end if;
  -- Eligibility is based on the final decision, never the submission date.
  with due as (
    select id from public.compensation_requests
    where status in ('approved','rejected') and reviewed_at<=now()-interval '60 days'
      and evidence_purged_at is null
      and evidence_image_hash ~ '^[a-f0-9]{64}$' and evidence_image_phash is not null
      and (
        (ticket_category='compensation' and reset_status is null and proof_image_data is null
          and evidence_image_url like 'data:image/%')
        or (ticket_category='otp_device_reset' and evidence_image_url is null
          and proof_image_data like 'data:image/%' and (
            (status='rejected' and reset_status='rejected') or
            (status='approved' and (reset_status='consumed' or
             (reset_status='approved_ready' and reset_approved_expires_at<=now())))
          ))
      )
    order by reviewed_at,id limit 100 for update skip locked
  ), purged as (
    update public.compensation_requests t set evidence_image_url=null,proof_image_data=null,
      proof_image_mime=null,evidence_purged_at=now()
    from due where t.id=due.id returning t.id,t.order_id,t.evidence_image_hash
  ), scrubbed as (
    update public.customer_evidence_logs l set device_info=l.device_info-'evidence_image_url'
    from purged p where l.source_ref='compensation_requests:'||p.id and l.order_id=p.order_id
      and l.event_type='WARRANTY_TICKET_CREATED'
      and l.device_info->>'evidence_image_hash'=p.evidence_image_hash
      and l.device_info->>'evidence_image_url' like 'data:image/%' returning l.id
  )
  select count(*) into cleared from purged;
  return cleared;
end $$;

-- The scheduler sends only a five-minute, single-use challenge. No customer
-- identifiers, image content, database keys or arbitrary destination URLs.
create or replace function public.queue_missing_evidence_hashes()
returns void language plpgsql security definer set search_path=pg_catalog,public,pg_temp as $$
declare challenge uuid:=gen_random_uuid();
begin
  if not pg_try_advisory_xact_lock(79021461) then return; end if;
  if not exists(select from public.compensation_requests
    where (evidence_image_hash is null or evidence_image_phash is null)
      and evidence_purged_at is null
      and (evidence_hash_attempted_at is null or evidence_hash_attempted_at<=now()-interval '24 hours')
      and (evidence_image_url like 'data:image/%' or proof_image_data like 'data:image/%')) then return; end if;
  insert into public.evidence_hash_job(singleton,token,valid_until) values(true,challenge,now()+interval '5 minutes')
  on conflict(singleton) do update set token=excluded.token,valid_until=excluded.valid_until
    where evidence_hash_job.valid_until<=now();
  if not found then return; end if;
  perform net.http_post(url:='https://anime.advpro.app/api/cron?job=proof-fingerprints',
    headers:=jsonb_build_object('Content-Type','application/json','x-proof-job',challenge::text),
    body:='{}'::jsonb,timeout_milliseconds:=45000);
end $$;

revoke all on function public.remember_compensation_proof(),public.check_retained_evidence(),
  public.claim_evidence_hash_job(uuid),public.complete_evidence_hash(uuid,text,text,bit),
  public.purge_closed_compensation_images(),public.queue_missing_evidence_hashes()
  from public,anon,authenticated,service_role;
grant execute on function public.claim_evidence_hash_job(uuid),public.complete_evidence_hash(uuid,text,text,bit)
  to service_role;

-- Named jobs are updated in place on repeat installation. Embedded Postgres
-- may have no scheduler. Make disabled scheduling explicit in such environments.
do $jobs$
begin
  if to_regnamespace('cron') is null then
    raise warning 'pg_cron is unavailable. No image jobs scheduled. Enable pg_cron and pg_net and rerun this migration.';
    return;
  end if;
  if to_regnamespace('net') is null then
    raise exception 'Enable pg_net before scheduling compensation evidence retention';
  end if;
  perform cron.schedule('advpro-proof-fingerprints','*/15 * * * *','select public.queue_missing_evidence_hashes()');
  perform cron.schedule('advpro-proof-retention','17 * * * *','select public.purge_closed_compensation_images()');
end $jobs$;
notify pgrst,'reload schema';
commit;
