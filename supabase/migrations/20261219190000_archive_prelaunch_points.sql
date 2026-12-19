-- Retain an audit trail outside the spendable ledger and customer history.
create table if not exists public.loyalty_prelaunch_archive (
  like public.customer_points_ledger including defaults,
  archived_at timestamptz not null default now(),
  primary key (id)
);
alter table public.loyalty_prelaunch_archive enable row level security;
revoke all on public.loyalty_prelaunch_archive from public, anon, authenticated, service_role;

create or replace function public.loyalty_guard_order_credit() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  cutoff constant timestamptz := '2026-12-19 13:51:02+00';
begin
  if not exists (
    select 1 from public.orders o where o.id = new.order_id and o.created_at >= cutoff
      and (o.salla_order_id like 'manual:%' or
        (o.loyalty_ordered_at >= cutoff and o.loyalty_paid and o.loyalty_fulfilled))
  ) then return null; end if;
  return new;
end $$;
revoke all on function public.loyalty_guard_order_credit() from public, anon, authenticated;

create or replace trigger loyalty_guard_order_credit before insert on public.customer_points_ledger
for each row when (new.reason_type in ('ORDER_PURCHASE','ORDER_REVIEW','REFERRAL_COMPLETED'))
execute function public.loyalty_guard_order_credit();

-- Move both credits and reversals so a corrected order never leaves a negative residue.
with moved as (
  delete from public.customer_points_ledger l using public.orders o
  where l.order_id = o.id
    and l.reason_type in ('ORDER_PURCHASE','ORDER_REVIEW','REFERRAL_COMPLETED','ORDER_CANCELLED')
    and (o.created_at < timestamptz '2026-12-19 13:51:02+00'
      or o.loyalty_ordered_at < timestamptz '2026-12-19 13:51:02+00')
  returning l.*
)
insert into public.loyalty_prelaunch_archive select moved.*, now() from moved;
