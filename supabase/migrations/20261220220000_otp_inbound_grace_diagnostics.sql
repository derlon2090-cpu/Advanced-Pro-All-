begin;

create table if not exists public.inbound_diagnostics (
  id bigint generated always as identity primary key,
  received_at timestamptz not null default now(),
  from_header text,
  resolved_target_email text,
  classification text not null check (classification in ('login_otp','login_confirmed','forbidden_account_action','ignored_other')),
  matched_order_id uuid,
  drop_reason text
);
create index if not exists inbound_diagnostics_latest_idx on public.inbound_diagnostics(received_at desc,id desc);
alter table public.inbound_diagnostics enable row level security;
revoke all on public.inbound_diagnostics from public,anon,authenticated;
grant select,insert on public.inbound_diagnostics to service_role;
grant usage,select on sequence public.inbound_diagnostics_id_seq to service_role;
create or replace function public.trim_inbound_diagnostics() returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
begin
  delete from public.inbound_diagnostics where id in
    (select id from public.inbound_diagnostics order by received_at desc,id desc offset 20);
  return null;
end $$;
drop trigger if exists trim_inbound_diagnostics_trigger on public.inbound_diagnostics;
create trigger trim_inbound_diagnostics_trigger after insert on public.inbound_diagnostics
for each statement execute function public.trim_inbound_diagnostics();

create table if not exists public.otp_pre_window (
  account_id uuid primary key references public.email_accounts(id) on delete cascade,
  order_id uuid not null references public.orders(id) on delete cascade,
  message_id text not null unique,
  received_at timestamptz not null,
  evidence jsonb not null,
  buffered_at timestamptz not null default now()
);
create index if not exists otp_pre_window_expiry_idx on public.otp_pre_window(received_at);
alter table public.otp_pre_window enable row level security;
revoke all on public.otp_pre_window from public,anon,authenticated;

create or replace function public.buffer_pre_window_otp(p_account uuid,p_data jsonb)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare target uuid; eligible_count integer; arrived timestamptz;
begin
  if p_data->>'kind' is distinct from 'login_otp' or p_data->'sealed' is null
     or coalesce(p_data->>'message_id','')='' then return '{"status":"ignored"}'::jsonb; end if;
  arrived:=(p_data->>'received_at')::timestamptz;
  if arrived is null or arrived>clock_timestamp() or arrived<clock_timestamp()-interval '60 seconds'
    then return '{"status":"expired"}'::jsonb; end if;
  perform pg_advisory_xact_lock(hashtextextended('otp-pre-window:'||p_account::text,0));
  if exists(select 1 from public.otp_sessions where account_id=p_account and expires_at>clock_timestamp()
    and status in ('waiting','approved','allowed_with_note','revealed'))
    then return '{"status":"active_window"}'::jsonb; end if;
  select (array_agg(o.id))[1],count(*) into target,eligible_count
  from public.account_assignments a join public.orders o on o.id=a.order_id
  join public.email_accounts e on e.id=a.email_account_id
  where a.email_account_id=p_account and a.released_at is null
    and coalesce(a.customer_expires_at,o.expires_at)>clock_timestamp()
    and o.payment_status='paid' and o.expires_at>clock_timestamp()
    and o.status::text not in ('failed','suspended_security','cancelled','expired','suspended')
    and e.is_active and e.archived_at is null and e.service_type='crunchyroll';
  if eligible_count<>1 then return '{"status":"ambiguous_order"}'::jsonb; end if;
  insert into public.otp_pre_window(account_id,order_id,message_id,received_at,evidence)
    values(p_account,target,p_data->>'message_id',arrived,p_data)
    on conflict(account_id) do update set order_id=excluded.order_id,message_id=excluded.message_id,
      received_at=excluded.received_at,evidence=excluded.evidence,buffered_at=now()
      where public.otp_pre_window.received_at<=excluded.received_at;
  return jsonb_build_object('status','buffered','order_id',target);
end $$;
revoke all on function public.buffer_pre_window_otp(uuid,jsonb) from public,anon,authenticated;
grant execute on function public.buffer_pre_window_otp(uuid,jsonb) to service_role;

create or replace function public.consume_pre_window_otp() returns trigger
language plpgsql security definer set search_path=public,pg_temp as $$
declare pending public.otp_pre_window; result jsonb;
begin
  if new.status<>'waiting' then return null; end if;
  if (select count(*) from public.account_assignments a join public.orders o on o.id=a.order_id
    where a.email_account_id=new.account_id and a.released_at is null and o.payment_status='paid'
      and coalesce(a.customer_expires_at,o.expires_at)>clock_timestamp()
      and o.expires_at>clock_timestamp() and o.status::text not in
        ('failed','suspended_security','cancelled','expired','suspended'))<>1 then return null; end if;
  select * into pending from public.otp_pre_window where account_id=new.account_id and order_id=new.order_id
    and received_at between new.started_at-interval '60 seconds' and new.started_at
    and not exists(select 1 from public.otp_receipts where message_id=otp_pre_window.message_id)
    for update;
  if not found then return null; end if;
  delete from public.otp_pre_window where account_id=new.account_id;
  select public.otp_gate('mail',new.account_id,new.order_id,
    pending.evidence||jsonb_build_object('received_at',new.started_at,'pre_window_received_at',pending.received_at)) into result;
  return null;
end $$;
drop trigger if exists consume_pre_window_otp_trigger on public.otp_sessions;
create trigger consume_pre_window_otp_trigger after insert or update of started_at on public.otp_sessions
for each row execute function public.consume_pre_window_otp();

create or replace function public.purge_expired_otp() returns void language sql security definer set search_path=public,pg_temp as $$
  delete from otp_sessions where expires_at<=now();
  delete from otp_receipts where received_at<now()-interval '30 days';
  delete from otp_pre_window where received_at<now()-interval '60 seconds';
$$;
revoke all on function public.purge_expired_otp() from public,anon,authenticated;
grant execute on function public.purge_expired_otp() to service_role;

commit;
