-- Advanced Pro / Crunchyroll inventory. Run as one transaction in Supabase SQL Editor.
-- Requires the existing shared-inventory link migration (20261229200000).
begin;
set local lock_timeout='5s';
set local search_path=pg_catalog,public,pg_temp;
set local timezone='UTC';
do $prerequisites$
begin
  if to_regprocedure('public.linked_crunchyroll_profile(public.orders,public.email_accounts)') is null
    or to_regprocedure('public.reset_crunchyroll_seats(uuid,text,boolean,uuid)') is null
    then raise exception 'Apply the shared inventory link and seat reset migrations first'; end if;
end $prerequisites$;

-- Old records can still be unlocked. Both encrypted activation fields are written on the next save.
alter table public.admin_numbered_accounts
  add column if not exists apple_email_enc jsonb,
  add column if not exists apple_password_enc jsonb;
alter table public.admin_numbered_accounts
  add column if not exists has_apple boolean generated always as
    (apple_email_enc is not null and apple_password_enc is not null) stored;
create or replace function public.check_apple_activation()
returns trigger language plpgsql set search_path=pg_catalog,public,pg_temp as $$
begin
  if not coalesce(
    new.apple_email_enc->>'alg'='aes-256-gcm' and new.apple_password_enc->>'alg'='aes-256-gcm'
    and length(new.apple_email_enc->>'ciphertext')>0 and length(new.apple_password_enc->>'ciphertext')>0
    and new.apple_email_enc ?& array['iv','tag'] and new.apple_password_enc ?& array['iv','tag'], false)
  then raise exception 'APPLE_ACTIVATION_REQUIRED' using errcode='23514'; end if;
  return new;
end $$;
revoke all on function public.check_apple_activation() from public,anon,authenticated;
drop trigger if exists require_apple_activation on public.admin_numbered_accounts;
create trigger require_apple_activation before insert or update of apple_email_enc,apple_password_enc,email_enc,password_enc
  on public.admin_numbered_accounts for each row execute function public.check_apple_activation();

-- Only the first run normalizes old parent terms. Renewals and account health survive subsequent runs.
do $year$
begin
  if not exists(select from pg_trigger where tgrelid='public.email_accounts'::regclass
                and tgname='crunchyroll_initial_year' and not tgisinternal) then
    update public.email_accounts set subscription_expires_at=created_at + interval '1 year'
      where service_type::text='crunchyroll' and archived_at is null and is_active
        and (subscription_expires_at is null or subscription_expires_at<created_at + interval '1 year');
  end if;
end $year$;

create or replace function public.initial_crunchyroll_year()
returns trigger language plpgsql set search_path=pg_catalog,public,pg_temp set timezone='UTC' as $$
begin
  if new.service_type::text='crunchyroll' then
    new.subscription_expires_at:=coalesce(new.created_at,now()) + interval '1 year';
  end if;
  return new;
end $$;
revoke all on function public.initial_crunchyroll_year() from public,anon,authenticated;
drop trigger if exists crunchyroll_initial_year on public.email_accounts;
create trigger crunchyroll_initial_year before insert on public.email_accounts
  for each row execute function public.initial_crunchyroll_year();

-- Release only the matching order. No change to payment, customer term, sibling profiles or quarantine.
create or replace function public.release_archived_crunchyroll_seat(p_order uuid)
returns void language plpgsql security definer set search_path=pg_catalog,public,pg_temp as $$
declare
  o public.orders;
  seat record;
begin
  select * into o from public.orders where id=p_order and service_type::text='crunchyroll'
    and (archived_at is not null or status::text='cancelled' or payment_status in ('refunded','cancelled')
         or lower(coalesce(salla_status,'')) in ('cancelled','canceled','refunded','ملغى','مسترد')) for update;
  if not found then return; end if;
  for seat in
    update public.account_assignments set released_at=coalesce(released_at,now()),
      reassigned_at=coalesce(reassigned_at,now()),status='revoked'
    where order_id=o.id and (released_at is null or reassigned_at is null or status<>'revoked')
    returning email_account_id,profile_number
  loop
    delete from public.otp_sessions where order_id=o.id and account_id=seat.email_account_id;
    update public.service_reauth_sessions set closed_at=now()
      where order_id=o.id and email_account_id=seat.email_account_id and closed_at is null;
    insert into public.audit_logs(store_id,actor_type,action,entity_type,entity_id,metadata)
      values(o.store_id,'system','crunchyroll_seat_released','order',o.id,
        jsonb_build_object('account_id',seat.email_account_id,'profile_number',seat.profile_number,
          'reason',case when o.archived_at is not null then 'archive' else 'cancellation' end));
  end loop;
end $$;
revoke all on function public.release_archived_crunchyroll_seat(uuid) from public,anon,authenticated,service_role;

create or replace function public.sync_crunchyroll_seat_release()
returns trigger language plpgsql security definer set search_path=pg_catalog,public,pg_temp as $$
begin
  perform public.release_archived_crunchyroll_seat(new.id);
  return new;
end $$;
revoke all on function public.sync_crunchyroll_seat_release() from public,anon,authenticated;
drop trigger if exists zz_crunchyroll_seat_release on public.orders;
create trigger zz_crunchyroll_seat_release after update of archived_at,status,payment_status,salla_status,expires_at
  on public.orders for each row when (new.service_type::text='crunchyroll' and
   (new.archived_at is not null or new.status::text='cancelled' or new.payment_status in ('cancelled','refunded')
     or lower(coalesce(new.salla_status,'')) in ('cancelled','canceled','refunded','ملغى','مسترد')))
  execute function public.sync_crunchyroll_seat_release();

-- Old assignments may be re-used only through an explicit new claim under the account lock.
create or replace function public.check_crunchyroll_parent()
returns trigger language plpgsql security definer set search_path=pg_catalog,public,pg_temp as $$
declare o public.orders;
begin
  if new.released_at is not null then return new; end if;
  select * into o from public.orders where id=new.order_id for update;
  if o.service_type::text='crunchyroll' then
    if o.archived_at is not null or o.status::text='cancelled' or o.payment_status in ('cancelled','refunded')
       or lower(coalesce(o.salla_status,'')) in ('cancelled','canceled','refunded','ملغى','مسترد')
      then raise exception 'INACTIVE_ORDER' using errcode='23514'; end if;
    if exists(select from public.email_accounts where id=new.email_account_id and subscription_expires_at<=now() for update)
      then raise exception 'PARENT_EXPIRED' using errcode='23514'; end if;
    new.reassigned_at:=null;
  end if;
  return new;
end $$;
revoke all on function public.check_crunchyroll_parent() from public,anon,authenticated;
drop trigger if exists check_crunchyroll_parent on public.account_assignments;
create trigger check_crunchyroll_parent before insert or update of order_id,email_account_id,released_at on public.account_assignments
  for each row execute function public.check_crunchyroll_parent();

-- Keep the product/store link and profile locks from the preceding migration.
CREATE OR REPLACE FUNCTION public.claim_order_inventory_seat(p_order public.orders, p_account_id uuid DEFAULT NULL::uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare v_account_id uuid; v_end timestamptz;
begin
  if p_order.renewal_scope is not null or (p_order.service_type::text='crunchyroll' and
    (p_order.archived_at is not null or p_order.status::text='cancelled' or p_order.payment_status in ('refunded','cancelled')
     or lower(coalesce(p_order.salla_status,'')) in ('cancelled','canceled','refunded','ملغى','مسترد'))) then return null; end if;
  v_end:=greatest(coalesce(p_order.expires_at,now()),now())
    + case when p_order.expires_at>now() then interval '0 days'
      else make_interval(days=>greatest(coalesce(p_order.duration_days,30),1)) end;
  select ea.id into v_account_id from public.email_accounts ea
  cross join lateral (
    select count(*) occupied from public.account_assignments a
    join public.orders o on o.id=a.order_id
    where a.email_account_id=ea.id and a.released_at is null and a.order_id<>p_order.id
      and public.order_holds_inventory_seat(o)
  ) seats
  where (p_account_id is null or ea.id=p_account_id)
    and (ea.store_id=p_order.store_id or public.linked_crunchyroll_profile(p_order,ea)) and ea.service_type=p_order.service_type
    and ea.account_mode=p_order.requested_account_mode
    and ea.is_active and ea.archived_at is null
    and coalesce(ea.integrity_status,'healthy')='healthy'
    and coalesce(ea.operational_status,'available')='available'
    and (ea.subscription_expires_at is null or ea.subscription_expires_at>now())
    and seats.occupied<ea.max_slots
    and (ea.service_type::text<>'crunchyroll' or ea.account_mode<>'shared' or ea.max_slots<>4 or exists(
      select from generate_series(1,4) n where not public.crunchyroll_pending_removal(ea.id,n,null)
        and not exists(select from public.account_assignments x join public.orders y on y.id=x.order_id
          where x.email_account_id=ea.id and x.profile_number=n and x.released_at is null
            and x.order_id<>p_order.id and public.order_holds_inventory_seat(y))))
    and not public.crunchyroll_waits_for_rotation(ea,seats.occupied)
  order by case when ea.service_type::text='crunchyroll' and ea.account_mode='shared'
      then seats.occupied else 0 end desc,
    ea.subscription_expires_at asc,ea.created_at asc,ea.id asc
  for update of ea skip locked limit 1;
  if v_account_id is null then return null; end if;
  if (select count(*) from public.account_assignments a join public.orders o on o.id=a.order_id
      where a.email_account_id=v_account_id and a.released_at is null and a.order_id<>p_order.id
        and public.order_holds_inventory_seat(o))
    >= (select max_slots from public.email_accounts where id=v_account_id) then return null; end if;
  insert into public.account_assignments(order_id,email_account_id,customer_expires_at,status)
    values(p_order.id,v_account_id,v_end,'active')
    on conflict(order_id) do update set email_account_id=excluded.email_account_id,
      customer_expires_at=excluded.customer_expires_at,status='active',assigned_at=now(),released_at=null,reassigned_at=null;
  update public.email_accounts set last_provisioned_at=now() where id=v_account_id;
  return v_account_id;
end $function$;
revoke all on function public.claim_order_inventory_seat(public.orders,uuid) from public,anon,authenticated;

do $backfill$
declare victim uuid;
begin
  for victim in select o.id from public.orders o
    where o.service_type::text='crunchyroll' and (o.archived_at is not null or o.status::text='cancelled'
      or o.payment_status in ('cancelled','refunded') or lower(coalesce(o.salla_status,'')) in ('cancelled','canceled','refunded','ملغى','مسترد'))
    and exists(select from public.account_assignments a where a.order_id=o.id and (a.released_at is null or a.reassigned_at is null))
    order by o.id for update
  loop
    perform public.release_archived_crunchyroll_seat(victim);
  end loop;
end $backfill$;
notify pgrst,'reload schema';
commit;

-- Both diagnostic counts should be zero. This query returns no customer or account details.
with bookings as (
  select a.email_account_id, ea.max_slots,
    (o.archived_at is not null or o.status::text='cancelled' or o.payment_status in ('cancelled','refunded')
      or lower(coalesce(o.salla_status,'')) in ('cancelled','canceled','refunded','ملغى','مسترد')) stale
  from public.account_assignments a
  join public.orders o on o.id=a.order_id
  join public.email_accounts ea on ea.id=a.email_account_id
  where a.released_at is null and o.service_type::text='crunchyroll'
)
select count(*) filter(where stale) as stale_bookings,
  (select count(*) from (select email_account_id from bookings
    group by email_account_id having count(*)>max(max_slots)) excess) as over_capacity_accounts
from bookings;
