begin;
set local lock_timeout='4s';

-- Provision links explicitly with an owner-reviewed transaction. Never infer
-- an inventory relationship from the age or number of stores.
create table if not exists public.crunchyroll_shared_inventory_links (
  order_store_id uuid primary key references public.stores(id),
  inventory_store_id uuid not null unique references public.stores(id),
  created_at timestamptz not null default now(),
  check (order_store_id <> inventory_store_id)
);
alter table public.crunchyroll_shared_inventory_links enable row level security;
revoke all on public.crunchyroll_shared_inventory_links from public, anon, authenticated, service_role;

-- A parent account supplies one specific Salla product. Never guess between SKUs.
create table if not exists public.crunchyroll_inventory_products (
  account_id uuid primary key references public.email_accounts(id) on delete cascade,
  salla_product_id text not null check(length(btrim(salla_product_id))>0)
);
alter table public.crunchyroll_inventory_products enable row level security;
revoke all on public.crunchyroll_inventory_products from public,anon,authenticated,service_role;

create or replace function public.map_shared_crunchyroll_product()
returns trigger language plpgsql security definer set search_path=pg_catalog,public,pg_temp as $$
begin
  if new.service_type::text='crunchyroll' and new.account_mode='shared' and new.max_slots=4
    and exists(select from public.crunchyroll_shared_inventory_links where inventory_store_id=new.store_id) then
    insert into public.crunchyroll_inventory_products(account_id,salla_product_id)
      select new.id,min(salla_product_id) from public.salla_product_mappings
      where service_type::text='crunchyroll' and portal_type='crunchyroll'
        and tier_type='shared_profile' and renewal_scope is null and nullif(trim(salla_product_id),'') is not null
      having count(distinct salla_product_id)=1
      on conflict(account_id) do nothing;
  end if;
  return new;
end $$;
revoke all on function public.map_shared_crunchyroll_product() from public,anon,authenticated,service_role;
drop trigger if exists map_shared_crunchyroll_product on public.email_accounts;
create trigger map_shared_crunchyroll_product after insert or update of account_mode,service_type,max_slots
  on public.email_accounts for each row execute function public.map_shared_crunchyroll_product();

create or replace function public.linked_crunchyroll_profile(p_order public.orders,p_stock public.email_accounts)
returns boolean language sql stable security definer set search_path=pg_catalog,public,pg_temp as $$
  select exists (
    select 1 from public.crunchyroll_shared_inventory_links l
    join public.stores stock on stock.id=l.inventory_store_id
    join public.stores merchant on merchant.id=l.order_store_id
    join public.crunchyroll_inventory_products product on product.account_id=p_stock.id
    where l.order_store_id=p_order.store_id and l.inventory_store_id=p_stock.store_id
      and stock.salla_merchant_id='manual-admin-store' and merchant.salla_merchant_id ~ '^[0-9]+$'
      and p_order.salla_order_id ~ '^[0-9]+$'
      and p_order.service_type::text='crunchyroll' and p_stock.service_type::text='crunchyroll'
      and p_order.requested_account_mode='shared' and p_stock.account_mode='shared'
      and p_stock.max_slots=4 and p_order.payment_status='paid'
      and p_order.tier_type='shared_profile' and p_order.archived_at is null
      and (p_order.is_profile_renewal is true or (
        p_order.renewal_scope is null and exists(
          select 1 from public.salla_order_portal_items i
          join public.salla_product_mappings m on m.salla_product_id=i.salla_product_id
          where i.order_id=p_order.id and i.portal_type='crunchyroll'
            and i.salla_product_id=product.salla_product_id and m.service_type::text='crunchyroll'
            and m.tier_type='shared_profile' and m.renewal_scope is null
        ) and not exists (
          select 1 from public.salla_order_portal_items i where i.order_id=p_order.id
          and i.portal_type='crunchyroll' and i.salla_product_id is distinct from product.salla_product_id
        )
      ))
  )
$$;
revoke all on function public.linked_crunchyroll_profile(public.orders,public.email_accounts) from public,anon,authenticated,service_role;

create or replace function public.guard_inventory_mode() returns trigger
language plpgsql security definer set search_path=public,pg_temp as $$
declare
  o public.orders;
  a public.email_accounts;
begin
  if tg_table_name='email_accounts' then
    if new.account_mode is distinct from old.account_mode and exists (
      select from public.account_assignments where email_account_id=old.id and released_at is null
    ) then raise exception 'ACCOUNT_OCCUPIED' using errcode='23514'; end if;
  elsif tg_table_name='orders' then
    if new.requested_account_mode is distinct from old.requested_account_mode and exists (
      select from public.account_assignments where order_id=old.id and released_at is null
    ) then raise exception 'ACCOUNT_MODE_MISMATCH' using errcode='23514'; end if;
  elsif new.released_at is null then
    select * into strict o from public.orders where id=new.order_id for update;
    select * into strict a from public.email_accounts where id=new.email_account_id for update;
    if o.renewal_scope is not null and not coalesce(o.is_profile_renewal,false) then
      raise exception 'RENEWAL_ONLY' using errcode='23514';
    end if;
    if a.account_mode is distinct from o.requested_account_mode or (a.store_id is distinct from o.store_id and not public.linked_crunchyroll_profile(o,a))
      or a.service_type is distinct from o.service_type or (o.service_type::text='crunchyroll'
        and o.tier_type is not null and (o.tier_type='private_account')<>(a.account_mode='private')) then
      raise exception 'ACCOUNT_MODE_MISMATCH' using errcode='23514';
    end if;
    if a.account_mode='private' and exists (
      select from public.account_assignments x join public.orders held on held.id=x.order_id
      where x.email_account_id=a.id and x.released_at is null and x.order_id<>new.order_id
        and x.id is distinct from new.id and public.order_holds_inventory_seat(held)
    ) then raise exception 'ACCOUNT_OCCUPIED' using errcode='23514'; end if;
  end if;
  return new;
end $$;

create or replace function public.claim_order_inventory_seat(p_order public.orders,p_account_id uuid default null)
returns uuid language plpgsql security definer set search_path=public as $$
declare v_account_id uuid; v_end timestamptz;
begin
  if p_order.renewal_scope is not null then return null; end if;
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
    and (ea.service_type::text='crunchyroll'
      or ea.subscription_expires_at is null or ea.subscription_expires_at>now())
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
      customer_expires_at=excluded.customer_expires_at,status='active',assigned_at=now(),released_at=null;
  update public.email_accounts set last_provisioned_at=now() where id=v_account_id;
  return v_account_id;
end $$;

create or replace function public.try_renew_crunchyroll_profile(p_order_id uuid)
returns jsonb language plpgsql security definer set search_path=public,extensions as $$
declare
  v_new public.orders%rowtype;
  v_old public.orders%rowtype;
  v_seat public.account_assignments%rowtype;
  v_account public.email_accounts%rowtype;
  v_seat_id uuid;
  v_end timestamptz;
  v_token text;
begin
  select * into v_new from public.orders where id=p_order_id for update;
  if not found or v_new.renewal_scope is null or v_new.is_profile_renewal or v_new.service_type::text <> 'crunchyroll' or v_new.payment_status <> 'paid'
    or v_new.status::text not in ('received','pending_assignment','awaiting_restock','active','delivered')
    or exists(select from public.account_assignments where order_id=p_order_id)
    or (v_new.loyalty_phone is null and coalesce(v_new.customer_phone,'') !~ '^\+[1-9][0-9]{7,14}$') then return null; end if;
  -- Do not guess between multiple subscriptions on the same phone number.
  begin
  select a.id into strict v_seat_id
  from public.account_assignments a
  join public.orders o on o.id=a.order_id
  join public.email_accounts ea on ea.id=a.email_account_id
  where o.id<>v_new.id and o.store_id=v_new.store_id and o.service_type::text='crunchyroll'
    and (o.customer_phone=v_new.customer_phone or o.loyalty_phone=v_new.loyalty_phone) and o.payment_status='paid'
    and coalesce(o.portal_type,'crunchyroll')=coalesce(v_new.portal_type,'crunchyroll')
    and o.created_at<=v_new.created_at
    and (v_new.renewal_scope='both' or o.requested_account_mode=v_new.renewal_scope)
    and ea.account_mode=o.requested_account_mode and (ea.store_id=v_new.store_id or public.linked_crunchyroll_profile(o,ea)) and ea.service_type=v_new.service_type
    and (o.locked_device_fingerprint_hash is null or v_new.locked_device_fingerprint_hash is null
      or o.locked_device_fingerprint_hash=v_new.locked_device_fingerprint_hash)
    and a.reassigned_at is null and a.profile_number is not null
    and coalesce(a.customer_expires_at,o.expires_at)>now()-interval '48 hours'
    and a.status in ('active','expired')
    and o.status::text not in ('cancelled','suspended','suspended_security')
    and ea.is_active and ea.archived_at is null
    and coalesce(ea.integrity_status,'healthy')='healthy'
    and coalesce(ea.operational_status,'available')='available'
    and not exists (select 1 from public.account_assignments other
      join public.orders occupied on occupied.id=other.order_id
      where other.email_account_id=a.email_account_id and (ea.account_mode='private' or other.profile_number=a.profile_number)
        and other.id<>a.id and other.released_at is null and public.order_holds_inventory_seat(occupied))
  order by a.id for update of a,ea,o;
  exception when no_data_found or too_many_rows then return null;
  end;
  select * into v_seat from public.account_assignments where id=v_seat_id;
  select * into v_old from public.orders where id=v_seat.order_id;
  select * into v_account from public.email_accounts where id=v_seat.email_account_id;
  v_end:=greatest(coalesce(v_seat.customer_expires_at,v_old.expires_at),now())
    + make_interval(days=>greatest(coalesce(v_new.duration_days,30),1));
  v_token:=coalesce(v_new.tracking_token,encode(gen_random_bytes(24),'hex'));
  update public.orders set status='expired',expires_at=least(coalesce(expires_at,now()),now()),
    tracking_token=null,updated_at=now() where id=v_old.id;
  update public.orders set tracking_token=v_token,status='delivered',starts_at=now(),expires_at=v_end,
    requested_account_mode=v_account.account_mode,
    tier_type=case when v_account.account_mode='private' then 'private_account' else 'shared_profile' end,
    is_profile_renewal=true,assignment_pending_at=null,updated_at=now() where id=v_new.id;
  update public.account_assignments set order_id=v_new.id,released_at=null,status='active',
    customer_expires_at=v_end,reassigned_at=null,assigned_at=now() where id=v_seat.id;
  -- The legacy BEFORE UPDATE trigger may choose a different free number when
  -- reopening a released row. Restore the customer's reserved profile.
  update public.account_assignments set profile_number=v_seat.profile_number where id=v_seat.id
    and profile_number is distinct from v_seat.profile_number;
  update public.email_accounts set needs_rotation=false where id=v_account.id
    and not exists (select 1 from public.account_assignments x where x.email_account_id=v_account.id
      and x.status='expired' and x.id<>v_seat.id);
  insert into public.audit_logs(store_id,actor_type,action,entity_type,entity_id,metadata)
    values(v_new.store_id,'system','profile_renewal','order',v_new.id,
      jsonb_build_object('previous_order_id',v_old.id,'account_id',v_account.id,'profile_number',v_seat.profile_number));
  return jsonb_build_object('assigned',true,'email_account_id',v_account.id,
    'tracking_token',v_token,'isRenewal',true,'profile_number',v_seat.profile_number,'awaitingRestock',false);
end $$;

commit;
