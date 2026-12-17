alter type public.order_status add value if not exists 'awaiting_restock';

alter table public.account_assignments
  add column if not exists customer_expires_at timestamptz,
  add column if not exists status text not null default 'active',
  add column if not exists reassigned_at timestamptz;
alter table public.account_assignments
  drop constraint if exists account_assignments_status_check;
alter table public.account_assignments
  add constraint account_assignments_status_check check (status in ('active','expired','revoked'));
update public.account_assignments a
set customer_expires_at = o.expires_at,
    status = case when o.status::text in ('cancelled','suspended_security') then 'revoked'
      when o.status::text = 'expired' or (o.expires_at is not null and o.expires_at <= now()) then 'expired'
      else 'active' end
from public.orders o where o.id = a.order_id;

alter table public.email_accounts
  add column if not exists needs_rotation boolean not null default false,
  add column if not exists last_rotated_at timestamptz;
update public.email_accounts ea set needs_rotation = true
where ea.service_type::text = 'crunchyroll' and exists (
  select 1 from public.account_assignments a where a.email_account_id = ea.id and a.status = 'expired'
);

create function public.sync_assignment_customer_expiry()
returns trigger language plpgsql set search_path=public as $$
begin
  update public.account_assignments
  set customer_expires_at = new.expires_at,
      status = case when new.status::text in ('cancelled','suspended_security') then 'revoked'
        when new.status::text = 'expired' or (new.expires_at is not null and new.expires_at <= now()) then 'expired'
        else 'active' end
  where order_id = new.id;
  return new;
end $$;
create trigger sync_assignment_customer_expiry
after update of expires_at,status on public.orders
for each row execute function public.sync_assignment_customer_expiry();

create function public.mark_reassigned_crunchyroll_profile()
returns trigger language plpgsql set search_path=public as $$
begin
  if new.profile_number is not null then
    update public.account_assignments previous_seat
    set reassigned_at = now()
    where previous_seat.email_account_id = new.email_account_id and previous_seat.profile_number = new.profile_number
      and previous_seat.id <> new.id and previous_seat.released_at is not null and previous_seat.reassigned_at is null;
  end if;
  return new;
end $$;
create trigger mark_reassigned_crunchyroll_profile
after insert or update of email_account_id,profile_number on public.account_assignments
for each row execute function public.mark_reassigned_crunchyroll_profile();

create function public.mark_expired_crunchyroll_seat(p_order_id uuid)
returns boolean language plpgsql security definer set search_path=public as $$
declare v_account_id uuid;
begin
  update public.account_assignments a set status = 'expired'
  from public.orders o
  where a.order_id = p_order_id and o.id = a.order_id and o.service_type::text = 'crunchyroll'
    and a.status = 'active' and a.customer_expires_at <= now()
  returning a.email_account_id into v_account_id;
  if v_account_id is not null then
    update public.email_accounts set needs_rotation = true where id = v_account_id;
    return true;
  end if;
  return false;
end $$;

create function public.expire_crunchyroll_seats()
returns integer language plpgsql security definer set search_path=public as $$
declare v_count integer;
begin
  with expired as (
    update public.account_assignments a set status = 'expired'
    from public.orders o
    where o.id = a.order_id and o.service_type::text = 'crunchyroll'
      and a.status = 'active' and a.customer_expires_at <= now()
    returning a.email_account_id
  ), marked as (
    update public.email_accounts ea set needs_rotation = true
    where ea.id in (select email_account_id from expired)
    returning ea.id
  ) select count(*) into v_count from expired;
  return v_count;
end $$;

revoke all on function public.mark_expired_crunchyroll_seat(uuid),public.expire_crunchyroll_seats()
  from public,anon,authenticated;
grant execute on function public.mark_expired_crunchyroll_seat(uuid),public.expire_crunchyroll_seats()
  to service_role;
