begin;
set local lock_timeout='3s';

-- The December intake replacement reset the path to public only.
alter function public.ingest_salla_paid_order(text,text,text,text,text,text,text,text,text,public.service_category_enum,integer,boolean,integer,text)
  set search_path = pg_catalog, public, extensions, pg_temp;

create table if not exists public.salla_poll_state (
  merchant text primary key,
  started_at timestamptz not null default now(),
  next_page integer not null default 1,
  lease uuid,
  locked_until timestamptz
);
create table if not exists public.salla_poll_orders (
  merchant text not null references public.salla_poll_state(merchant),
  order_id text not null,
  revision text not null,
  created_at timestamptz not null,
  retry_at timestamptz default now(),
  primary key(merchant,order_id)
);
create index if not exists salla_poll_due on public.salla_poll_orders(merchant,retry_at) where retry_at is not null;
alter table public.salla_poll_state enable row level security;
alter table public.salla_poll_orders enable row level security;
revoke all on public.salla_poll_state, public.salla_poll_orders from public,anon,authenticated;
grant select,insert,update on public.salla_poll_state,public.salla_poll_orders to service_role;

create or replace function public.claim_salla_poll(p_merchant text)
returns setof public.salla_poll_state language sql set search_path=pg_catalog,public,pg_temp as $$
  insert into public.salla_poll_state as s(merchant,lease,locked_until)
  values(p_merchant,gen_random_uuid(),now()+interval '55 seconds')
  on conflict(merchant) do update set lease=excluded.lease, locked_until=excluded.locked_until
  where s.locked_until is null or s.locked_until < now()
  returning *;
$$;

create or replace function public.queue_salla_poll(p_merchant text,p_lease uuid,p_rows jsonb,p_next integer)
returns setof public.salla_poll_orders language plpgsql set search_path=pg_catalog,public,pg_temp as $$
declare v_start timestamptz;
begin
  update public.salla_poll_state set next_page=p_next
    where merchant=p_merchant and lease=p_lease and locked_until>now()
    returning started_at into strict v_start;
  insert into public.salla_poll_orders as q(merchant,order_id,revision,created_at)
    select p_merchant,r.id,r.revision,r.created_at
    from jsonb_to_recordset(p_rows) as r(id text,revision text,created_at timestamptz)
    where r.created_at >= v_start - interval '168 hours' and r.created_at <= now()
    on conflict(merchant,order_id) do update set revision=excluded.revision,retry_at=now()
    where q.revision is distinct from excluded.revision;
  -- Reserve a slot for the oldest waiting order even during continuous intake.
  return query
    with oldest as (select order_id from public.salla_poll_orders
      where merchant=p_merchant and retry_at<=now() order by retry_at,created_at limit 1)
    select q.* from public.salla_poll_orders q
    where q.merchant=p_merchant and q.retry_at<=now()
    order by (q.order_id in (select order_id from oldest)) desc,q.created_at desc limit 6;
end $$;
revoke all on function public.claim_salla_poll(text),public.queue_salla_poll(text,uuid,jsonb,integer) from public,anon,authenticated;
grant execute on function public.claim_salla_poll(text),public.queue_salla_poll(text,uuid,jsonb,integer) to service_role;
notify pgrst,'reload schema';
commit;
