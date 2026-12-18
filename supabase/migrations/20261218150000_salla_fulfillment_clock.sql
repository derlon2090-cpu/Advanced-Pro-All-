begin;
set local lock_timeout = '3s';

-- A Salla snapshot may precede payment, assignment and the final product duration.
alter table public.orders alter column starts_at drop not null;

create or replace function public.apply_salla_fulfillment_clock()
returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
  current_state text := lower(trim(new.salla_status));
  reviewing text[] := array['under_review','in_progress','pending','processing','received','preparing','تحت المراجعة'];
  fulfilled text[] := array['completed','delivered','تم التنفيذ'];
begin
  if new.status::text in ('cancelled','refunded','expired','suspended','suspended_security')
    or new.payment_status::text in ('cancelled','refunded') then return new; end if;

  if current_state = any(reviewing) then
    new.starts_at := null;
    new.expires_at := null;
    new.warranty_expires_at := null;
  elsif current_state = any(fulfilled) then
    -- Historical imports supply the original term after inserting the snapshot.
    if tg_op = 'INSERT' and new.payment_status::text = 'pending' then return new; end if;
    if tg_op = 'UPDATE' and lower(trim(old.salla_status)) = any(fulfilled)
      and old.expires_at is null and new.payment_status::text = 'pending'
      and new.status::text = 'received' and new.starts_at is not null
      and new.starts_at is distinct from old.starts_at then return new; end if;
    if tg_op = 'INSERT' or lower(trim(old.salla_status)) = any(reviewing) or old.starts_at is null then
      new.starts_at := statement_timestamp();
    elsif lower(trim(old.salla_status)) = any(fulfilled) and
      (old.payment_status is distinct from new.payment_status or old.duration_days is distinct from new.duration_days
       or old.warranty_days is distinct from new.warranty_days or old.has_warranty is distinct from new.has_warranty
       or (old.status is distinct from new.status and new.status::text in ('active','delivered'))) then
      new.starts_at := old.starts_at;
    else
      return new;
    end if;
    new.expires_at := new.starts_at + make_interval(days => new.duration_days);
    new.warranty_expires_at := case when new.has_warranty then new.starts_at + make_interval(days => new.warranty_days) end;
  end if;
  return new;
end $$;

create or replace trigger salla_fulfillment_clock
before insert or update of salla_status,status,payment_status,duration_days,has_warranty,warranty_days,starts_at,expires_at,warranty_expires_at
on public.orders for each row execute function public.apply_salla_fulfillment_clock();

-- Clear provisional dates on orders already awaiting fulfillment.
update public.orders set starts_at = null
where lower(trim(salla_status)) in ('under_review','in_progress','pending','processing','received','preparing','تحت المراجعة')
  and status::text not in ('cancelled','refunded','expired','suspended','suspended_security')
  and payment_status::text not in ('cancelled','refunded') and starts_at is not null;
commit;
