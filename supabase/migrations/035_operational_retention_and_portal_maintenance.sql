-- Shared/private inventory capacity, automatic reclamation, and per-portal operations.

alter type public.order_status add value if not exists 'expired';

alter table public.email_accounts
  add column if not exists account_mode text not null default 'shared',
  add column if not exists last_provisioned_at timestamptz,
  add column if not exists customer_updated_password_at timestamptz,
  add column if not exists health_score integer not null default 100;

alter table public.orders
  add column if not exists requested_account_mode text not null default 'shared';

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'email_accounts_account_mode_check') then
    alter table public.email_accounts add constraint email_accounts_account_mode_check
      check (account_mode in ('shared','private'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'orders_requested_account_mode_check') then
    alter table public.orders add constraint orders_requested_account_mode_check
      check (requested_account_mode in ('shared','private'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'email_accounts_health_score_check') then
    alter table public.email_accounts add constraint email_accounts_health_score_check
      check (health_score between 0 and 100);
  end if;
end $$;

update public.email_accounts
set max_slots = case when account_mode = 'private' then 1 else 4 end
where max_slots is distinct from case when account_mode = 'private' then 1 else 4 end;

create or replace function public.enforce_account_mode_capacity()
returns trigger language plpgsql set search_path = public as $$
begin
  new.max_slots := case when new.account_mode = 'private' then 1 else 4 end;
  return new;
end $$;

drop trigger if exists enforce_account_mode_capacity on public.email_accounts;
create trigger enforce_account_mode_capacity
before insert or update of account_mode, max_slots on public.email_accounts
for each row execute function public.enforce_account_mode_capacity();

alter table public.system_settings
  add column if not exists maintenance_config jsonb not null default
    '{"home":{"enabled":false,"message":""},"anime":{"enabled":false,"message":""},"gpt":{"enabled":false,"message":""},"warranty":{"enabled":false,"message":""}}'::jsonb,
  add column if not exists service_notices jsonb not null default
    '{"crunchyroll":{"enabled":false,"message":""},"chatgpt":{"enabled":false,"message":""}}'::jsonb;

create or replace function public.assign_order_to_available_account(p_order_id uuid)
returns table (assigned boolean, email_account_id uuid, tracking_token text)
language plpgsql security definer set search_path = public as $$
declare
  v_order public.orders%rowtype;
  v_account_id uuid;
  v_token text;
  v_started_at timestamptz := now();
begin
  select * into v_order from public.orders where id = p_order_id for update;
  if not found then raise exception 'order not found'; end if;

  select ea.id into v_account_id
  from public.email_accounts ea
  left join lateral (
    select count(*)::integer as active_slots
    from public.account_assignments aa
    join public.orders assigned_order on assigned_order.id = aa.order_id
    where aa.email_account_id = ea.id
      and aa.released_at is null
      and (assigned_order.expires_at is null or assigned_order.expires_at > now())
  ) used on true
  where ea.store_id = v_order.store_id
    and ea.service_type = v_order.service_type
    and ea.account_mode = coalesce(v_order.requested_account_mode, 'shared')
    and ea.is_active
    and ea.archived_at is null
    and coalesce(ea.integrity_status, 'healthy') = 'healthy'
    and coalesce(ea.operational_status, 'available') = 'available'
    and (ea.subscription_expires_at is null or ea.subscription_expires_at > now())
    and used.active_slots < ea.max_slots
  order by
    (ea.last_provisioned_at is null or ea.last_provisioned_at <= now() - interval '60 seconds') desc,
    used.active_slots asc,
    ea.health_score desc,
    ea.last_provisioned_at asc nulls first,
    ea.created_at asc
  for update of ea skip locked
  limit 1;

  if v_account_id is null then
    update public.orders set status = 'pending_assignment', assignment_pending_at = coalesce(assignment_pending_at, now()), updated_at = now()
    where id = p_order_id;
    return query select false, null::uuid, null::text;
    return;
  end if;

  insert into public.account_assignments(order_id, email_account_id)
  values(p_order_id, v_account_id)
  on conflict(order_id) do nothing;

  update public.email_accounts set last_provisioned_at = v_started_at where id = v_account_id;
  select coalesce(o.tracking_token, encode(gen_random_bytes(24), 'hex')) into v_token
  from public.orders o where o.id = p_order_id;
  update public.orders set
    tracking_token = v_token,
    status = 'delivered',
    starts_at = v_started_at,
    expires_at = v_started_at + make_interval(days => greatest(coalesce(duration_days, 30), 1)),
    warranty_expires_at = case when has_warranty
      then v_started_at + make_interval(days => greatest(coalesce(warranty_days, duration_days, 30), 1))
      else null end,
    assignment_pending_at = null,
    updated_at = v_started_at
  where id = p_order_id;
  return query select true, v_account_id, v_token;
end $$;

create or replace function public.reclaim_expired_account_slots()
returns table(
  email_account_id uuid,
  mailbox_alias text,
  account_mode text,
  released_slots integer,
  active_slots integer
)
language plpgsql security definer set search_path = public as $$
begin
  return query
  with expired as (
    select aa.id as assignment_id, aa.email_account_id, aa.order_id
    from public.account_assignments aa
    join public.orders o on o.id = aa.order_id
    where aa.released_at is null and o.expires_at < now()
    for update of aa skip locked
  ),
  released as (
    update public.account_assignments aa
    set released_at = now()
    from expired e
    where aa.id = e.assignment_id
    returning e.email_account_id, e.order_id
  ),
  expired_orders as (
    update public.orders o
    set status = 'expired'::text::public.order_status, updated_at = now()
    from released r
    where o.id = r.order_id
    returning o.id
  ),
  grouped as (
    select r.email_account_id, count(*)::integer as released_slots
    from released r group by r.email_account_id
  )
  select ea.id, ea.mailbox_alias, ea.account_mode, g.released_slots,
    (select count(*)::integer from public.account_assignments current_assignment
      where current_assignment.email_account_id = ea.id and current_assignment.released_at is null)
  from grouped g join public.email_accounts ea on ea.id = g.email_account_id;
end $$;

revoke all on function public.assign_order_to_available_account(uuid) from public;
revoke all on function public.reclaim_expired_account_slots() from public;
grant execute on function public.reclaim_expired_account_slots() to service_role;

drop view if exists public.admin_capacity_radar;
create view public.admin_capacity_radar as
select ea.store_id, ea.service_type, ea.account_mode,
       coalesce(sum(ea.max_slots), 0)::integer as total_slots,
       coalesce(sum(ea.max_slots - used.used_slots), 0)::integer as available_slots,
       coalesce(sum(used.used_slots), 0)::integer as occupied_slots,
       coalesce(sum(ea.max_slots - used.used_slots), 0) <= 2 as low_capacity
from public.email_accounts ea
left join lateral (
  select count(*)::integer as used_slots
  from public.account_assignments aa
  join public.orders o on o.id = aa.order_id
  where aa.email_account_id = ea.id and aa.released_at is null
    and (o.expires_at is null or o.expires_at > now())
) used on true
where ea.is_active
group by ea.store_id, ea.service_type, ea.account_mode;

revoke all on public.admin_capacity_radar from public;
