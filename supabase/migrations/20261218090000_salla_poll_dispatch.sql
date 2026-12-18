begin;
set local lock_timeout='3s';

-- Only the scheduler issues tickets. One request can claim a ticket, once.
create table if not exists public.salla_poll_dispatch (
  singleton boolean primary key default true check (singleton),
  ticket_hash bytea not null,
  expires_at timestamptz not null,
  request_id bigint,
  accepted_at timestamptz
);
alter table public.salla_poll_dispatch enable row level security;
revoke all on public.salla_poll_dispatch from public, anon, authenticated, service_role;

create or replace function public.accept_salla_poll(p_ticket uuid)
returns boolean language sql security definer set search_path=pg_catalog,pg_temp as $$
  with accepted as (
    update public.salla_poll_dispatch set accepted_at=clock_timestamp()
    where singleton and accepted_at is null and expires_at>clock_timestamp()
      and ticket_hash=sha256(uuid_send(p_ticket))
    returning true
  )
  select exists(select from accepted);
$$;
revoke all on function public.accept_salla_poll(uuid) from public,anon,authenticated;
grant execute on function public.accept_salla_poll(uuid) to service_role;
notify pgrst,'reload schema';
commit;
