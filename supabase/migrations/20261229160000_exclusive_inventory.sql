begin;
set local lock_timeout = '3s';

-- A renewal SKU may cover one tier or both when the store uses one price.
alter table public.salla_product_mappings add column if not exists renewal_scope text
  check (renewal_scope is null or (renewal_scope in ('shared','private','both') and service_type::text='crunchyroll' and portal_type='crunchyroll'));
create unique index if not exists crunchyroll_renewal_scope_unique on public.salla_product_mappings(renewal_scope)
  where renewal_scope is not null;
alter table public.orders add column if not exists renewal_scope text check (renewal_scope in ('shared','private','both'));

create or replace function public.loyalty_ingest_salla_order(
  p_event_id text, p_merchant_id text, p_store_name text, p_order_id text,
  p_order_number text, p_customer_id text, p_customer_name text, p_customer_phone text,
  p_product_name text, p_service_type public.service_category_enum, p_duration_days integer,
  p_has_warranty boolean, p_warranty_days integer, p_acknowledgment_text text, p_items jsonb
) returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_order_id uuid;
  v_ordered_at timestamptz := (p_items->0->>'ordered_at')::timestamptz;
begin
  perform pg_advisory_xact_lock(hashtextextended('salla-order:' || p_order_id,0));
  if exists(select 1 from public.loyalty_salla_revocations where salla_order_id=p_order_id) then return null; end if;
  v_order_id := public.ingest_salla_paid_order(p_event_id,p_merchant_id,p_store_name,p_order_id,p_order_number,
    p_customer_id,p_customer_name,p_customer_phone,p_product_name,p_service_type,p_duration_days,
    p_has_warranty,p_warranty_days,p_acknowledgment_text);
  -- Persist the purchased variant before another transaction can allocate stock.
  -- Partial duplicate notifications must not replace the original selection.
  if p_service_type::text='crunchyroll' and p_items->0->>'requested_account_mode' in ('private','shared') then
    update public.orders set
      portal_type='crunchyroll',portal_url='https://anime.advpro.app',
      renewal_scope=(select m.renewal_scope from public.salla_product_mappings m
        where m.salla_product_id=p_items->0->>'portal_product_id' and m.service_type::text='crunchyroll'),
      requested_account_mode=p_items->0->>'requested_account_mode',
      tier_type=case when p_items->0->>'requested_account_mode'='private' then 'private_account' else 'shared_profile' end
    where id=v_order_id and service_type::text='crunchyroll' and tier_type is null
      and not exists (select from public.account_assignments where order_id=v_order_id and released_at is null);
  end if;
  -- Later syncs may fill missing evidence, never replace a recorded quantity or creation date.
  update public.orders set
    loyalty_ordered_at = coalesce(loyalty_ordered_at,case when isfinite(v_ordered_at) then v_ordered_at end),
    loyalty_paid = loyalty_paid or coalesce(p_items->0->>'payment_confirmed' = 'true',false),
    customer_phone = case when loyalty_phone is null and public.loyalty_phone(p_customer_phone) is not null
      then p_customer_phone else customer_phone end,
    loyalty_items = coalesce(loyalty_items,public.loyalty_snapshot(p_items))
  where id = v_order_id and salla_order_id = p_order_id and payment_status in ('paid','completed')
    and status::text <> 'cancelled' and created_at >= timestamptz '2026-12-19 13:51:02+00'
    and (loyalty_items is null or loyalty_ordered_at is null or not loyalty_paid or loyalty_phone is null);
  return v_order_id;
end $$;

create or replace function public.admin_activate_order_with_account(
  p_order_number text, p_order_id uuid, p_account_id uuid, p_reason text default null
)
returns jsonb language plpgsql security definer set search_path = pg_catalog, public, extensions as $$
declare
  v_order public.orders%rowtype;
  v_account public.email_accounts%rowtype;
  v_claimed uuid;
  v_profile smallint;
  v_now timestamptz := clock_timestamp();
begin
  if p_account_id is null then return jsonb_build_object('code','INVALID_ACCOUNT'); end if;
  begin
    select * into strict v_order from public.orders
    where order_number = p_order_number and (p_order_id is null or id = p_order_id)
    for update;
  exception
    when no_data_found then return jsonb_build_object('code','ORDER_NOT_FOUND');
    when too_many_rows then return jsonb_build_object('code','AMBIGUOUS_ORDER');
  end;
  if v_order.status::text = 'cancelled' or v_order.payment_status in ('refunded','cancelled') then
    return jsonb_build_object('code','ORDER_CANCELLED');
  end if;
  if v_order.status::text = 'expired' or (v_order.expires_at is not null and v_order.expires_at <= v_now) then
    return jsonb_build_object('code','EXPIRY_REQUIRED');
  end if;
  if v_order.payment_status <> 'paid' then return jsonb_build_object('code','ORDER_UNPAID'); end if;

  select * into v_account from public.email_accounts where id = p_account_id;
  if not found or v_account.store_id is distinct from v_order.store_id
      or v_account.service_type is distinct from v_order.service_type then
    return jsonb_build_object('code','INVALID_ACCOUNT');
  end if;
  if v_account.account_mode is distinct from v_order.requested_account_mode then
    return jsonb_build_object('code','ACCOUNT_MODE_MISMATCH');
  end if;
  v_claimed := public.claim_order_inventory_seat(v_order, p_account_id);
  if v_claimed is null then return jsonb_build_object('code','ACCOUNT_UNAVAILABLE'); end if;

  update public.orders set status = 'active',
    tracking_token = coalesce(tracking_token, encode(gen_random_bytes(24), 'hex')),
    assignment_pending_at = null, updated_at = v_now
  where id = v_order.id;
  select profile_number into v_profile from public.account_assignments where order_id = v_order.id;
  perform public.record_customer_evidence(v_order.id, 'ADMIN_ACTION', 'تفعيل الطلب وتسكين الحساب',
    nullif(concat_ws(' • ', 'الحساب: ' || v_account.mailbox_alias,
      case when v_account.service_type::text = 'crunchyroll' and v_account.account_mode='shared' and v_profile is not null
        then 'ملف كرانشي رول ' || v_profile end,
      case when nullif(btrim(p_reason), '') is not null
        then 'السبب: ' || left(btrim(p_reason), 1000) end), ''),
    p_created_at => v_now);
  return jsonb_build_object('code','OK','status','active','account_id',v_claimed,'profile_number',v_profile);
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
    and ea.account_mode=o.requested_account_mode and ea.store_id=v_new.store_id and ea.service_type=v_new.service_type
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

-- One sale per private account. Viewing devices never consume inventory slots.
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
    if a.account_mode is distinct from o.requested_account_mode or a.store_id is distinct from o.store_id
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
revoke all on function public.guard_inventory_mode() from public,anon,authenticated;
drop trigger if exists protect_assigned_account_mode on public.email_accounts;
create trigger protect_assigned_account_mode before update of account_mode on public.email_accounts
  for each row execute function public.guard_inventory_mode();
drop trigger if exists protect_purchased_mode on public.orders;
create trigger protect_purchased_mode before update of requested_account_mode on public.orders
  for each row execute function public.guard_inventory_mode();
drop trigger if exists protect_inventory_assignment on public.account_assignments;
create trigger protect_inventory_assignment before insert or update of order_id,email_account_id,released_at
  on public.account_assignments for each row execute function public.guard_inventory_mode();

create or replace function public.allocate_best_slot(p_order_id uuid)
returns jsonb language plpgsql security definer set search_path=public as $$
declare
  v_order public.orders%rowtype;
  v_renewal jsonb;
  v_result record;
  v_account_id uuid;
begin
  select * into v_order from public.orders where id=p_order_id for update;
  if not found or v_order.payment_status<>'paid' then
    return jsonb_build_object('assigned',false);
  end if;
  if v_order.service_type::text='crunchyroll' then
    if v_order.renewal_scope is not null then
      if exists(select from public.account_assignments where order_id=p_order_id and released_at is null) then
        return jsonb_build_object('assigned',false,'isRenewal',true,'tracking_token',v_order.tracking_token);
      end if;
      v_renewal:=public.try_renew_crunchyroll_profile(p_order_id);
      if v_renewal is not null then return v_renewal; end if;
      insert into public.admin_notifications(dedupe_key,category,severity,title,message,source,action_tab,is_read)
        values('renewal-review:'||p_order_id,'inventory','warning','تجديد يحتاج مطابقة',
        'تعذّرت مطابقة طلب التجديد رقم '||v_order.order_number||' بمقعد واحد مؤهل. لم يُصرف حساب جديد.',
        'inventory','orders',false) on conflict(dedupe_key) do nothing;
      return jsonb_build_object('assigned',false,'renewalReview',true,'awaitingRestock',false);
    end if;
    if v_order.status::text in ('active','delivered') and v_order.expires_at>now() then
      select email_account_id into v_account_id from public.account_assignments
        where order_id=p_order_id and released_at is null;
      if v_account_id is not null then
        return jsonb_build_object('assigned',false,'email_account_id',v_account_id,
          'tracking_token',v_order.tracking_token,'awaitingRestock',false);
      end if;
      v_account_id:=public.claim_order_inventory_seat(v_order);
      if v_account_id is not null then
        return jsonb_build_object('assigned',true,'email_account_id',v_account_id,
          'tracking_token',v_order.tracking_token,'isRenewal',false,'awaitingRestock',false);
      end if;
      return jsonb_build_object('assigned',false,'tracking_token',v_order.tracking_token,
        'isRenewal',false,'awaitingRestock',true);
    end if;
    if v_order.status::text='awaiting_restock' then
      update public.orders set status='pending_assignment' where id=p_order_id;
    end if;
  end if;
  select * into v_result from public.assign_order_to_available_account(p_order_id);
  if v_result.assigned then
    return jsonb_build_object('assigned',true,'email_account_id',v_result.email_account_id,
      'tracking_token',v_result.tracking_token,'isRenewal',false,'awaitingRestock',false);
  end if;
  if v_order.service_type::text='crunchyroll' and v_order.status::text in ('received','pending_assignment','awaiting_restock') then
    update public.orders set status='awaiting_restock',updated_at=now() where id=p_order_id and status::text='pending_assignment';
    insert into public.admin_notifications(dedupe_key,category,severity,title,message,source,action_tab,is_read)
      values('restock:'||p_order_id::text,'inventory','warning','طلب بانتظار تجهيز الدفعة',
        'طلب كرانشي رول مدفوع بانتظار مقعد مطابق.','inventory','accounts',false)
      on conflict(dedupe_key) do nothing;
  end if;
  return jsonb_build_object('assigned',false,'tracking_token',v_result.tracking_token,
    'isRenewal',false,'awaitingRestock',v_order.service_type::text='crunchyroll');
end $$;

-- A sibling renewal must not make an expired profile available before removal.
create or replace function public.crunchyroll_pending_removal(p_account uuid,p_number integer,p_except uuid)
returns boolean language sql stable set search_path=public,pg_temp as $$
  select exists(select from public.account_assignments a join public.orders o on o.id=a.order_id
    where a.email_account_id=p_account and a.profile_number=p_number and a.id is distinct from p_except
      and a.reassigned_at is null and a.status<>'revoked' and o.payment_status='paid'
      and o.status::text<>'cancelled' and o.expires_at<=now()-interval '48 hours')
$$;

create or replace function public.assign_crunchyroll_profile()
returns trigger language plpgsql set search_path = public as $$
declare
  account public.email_accounts%rowtype;
  v_number smallint;
  v_occupied bigint;
begin
  if new.released_at is not null then return new; end if;
  -- The account lock serializes competing seat claims.
  select * into account from public.email_accounts
    where id = new.email_account_id for update;
  if account.service_type::text is distinct from 'crunchyroll' then
    new.profile_number := null;
    return new;
  end if;
  if tg_op = 'UPDATE' then
    if old.email_account_id = new.email_account_id
      and old.released_at is null and old.profile_number between 1 and 4
      and not exists (
        select 1 from public.account_assignments aa
        join public.orders o on o.id = aa.order_id
        where aa.email_account_id = new.email_account_id and aa.released_at is null
          and aa.id <> new.id and aa.profile_number = old.profile_number
          and public.order_holds_inventory_seat(o)
      ) then
      return new;
    end if;
  end if;
  if account.account_mode='shared' then
    select count(*) into v_occupied from public.account_assignments a
    join public.orders o on o.id=a.order_id
    where a.email_account_id=account.id and a.released_at is null
      and a.order_id<>new.order_id and public.order_holds_inventory_seat(o);
    if public.crunchyroll_waits_for_rotation(account,v_occupied) then
      raise exception 'A finished Crunchyroll cohort must be rotated before allocating another seat';
    end if;
  end if;
  select n into v_number from generate_series(1,4) n
  where not exists (
    select 1 from public.account_assignments aa
    join public.orders o on o.id = aa.order_id
    where aa.email_account_id = new.email_account_id and aa.released_at is null
      and aa.id is distinct from new.id and aa.profile_number = n
      and public.order_holds_inventory_seat(o)
  ) and (account.account_mode<>'shared' or account.max_slots<>4
    or not public.crunchyroll_pending_removal(account.id,n,new.id))
  order by n limit 1;
  if v_number is null then raise exception 'No Crunchyroll profile available for account %', new.email_account_id; end if;
  new.profile_number := v_number;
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
    and ea.store_id=p_order.store_id and ea.service_type=p_order.service_type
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

commit;
