alter table public.orders add column if not exists is_profile_renewal boolean not null default false;

create or replace function public.claim_order_inventory_seat(p_order public.orders,p_account_id uuid default null)
returns uuid language plpgsql security definer set search_path=public as $$
declare v_account_id uuid; v_end timestamptz;
begin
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
    and (case when ea.service_type::text='crunchyroll' then ea.subscription_expires_at>=v_end
      else ea.subscription_expires_at is null or ea.subscription_expires_at>now() end)
    and seats.occupied<ea.max_slots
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
  if not found or v_new.service_type::text <> 'crunchyroll' or v_new.payment_status <> 'paid'
    or v_new.status::text not in ('received','pending_assignment','awaiting_restock')
    or v_new.customer_phone !~ '^\+[1-9][0-9]{7,14}$' then return null; end if;
  select a.id into v_seat_id
  from public.account_assignments a
  join public.orders o on o.id=a.order_id
  join public.email_accounts ea on ea.id=a.email_account_id
  where o.id<>v_new.id and o.store_id=v_new.store_id and o.service_type::text='crunchyroll'
    and o.customer_phone=v_new.customer_phone and o.payment_status='paid'
    and coalesce(o.portal_type,'crunchyroll')=coalesce(v_new.portal_type,'crunchyroll')
    and coalesce(o.tier_type,case when o.requested_account_mode='private' then 'private_account' else 'shared_profile' end)
      =coalesce(v_new.tier_type,case when v_new.requested_account_mode='private' then 'private_account' else 'shared_profile' end)
    and o.requested_account_mode=v_new.requested_account_mode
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
      where other.email_account_id=a.email_account_id and other.profile_number=a.profile_number
        and other.id<>a.id and other.released_at is null and public.order_holds_inventory_seat(occupied))
  order by coalesce(a.customer_expires_at,o.expires_at) desc,a.id
  for update of a,ea skip locked limit 1;
  if v_seat_id is null then return null; end if;
  select * into v_seat from public.account_assignments where id=v_seat_id;
  select * into v_old from public.orders where id=v_seat.order_id;
  select * into v_account from public.email_accounts where id=v_seat.email_account_id;
  v_end:=greatest(coalesce(v_seat.customer_expires_at,v_old.expires_at),now())
    + make_interval(days=>greatest(coalesce(v_new.duration_days,30),1));
  if v_account.subscription_expires_at is null or v_account.subscription_expires_at<v_end then return null; end if;
  v_token:=coalesce(v_new.tracking_token,encode(gen_random_bytes(24),'hex'));
  update public.orders set status='expired',expires_at=least(coalesce(expires_at,now()),now()),
    tracking_token=null,updated_at=now() where id=v_old.id;
  update public.orders set tracking_token=v_token,status='delivered',starts_at=now(),expires_at=v_end,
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

create or replace function public.allocate_best_slot(p_order_id uuid)
returns jsonb language plpgsql security definer set search_path=public as $$
declare v_order public.orders%rowtype; v_renewal jsonb; v_result record;
begin
  select * into v_order from public.orders where id=p_order_id;
  if not found or v_order.payment_status<>'paid' then return jsonb_build_object('assigned',false); end if;
  if v_order.service_type::text='crunchyroll' then
    v_renewal:=public.try_renew_crunchyroll_profile(p_order_id);
    if v_renewal is not null then return v_renewal; end if;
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

create or replace function public.fill_crunchyroll_waitlist()
returns integer language plpgsql security definer set search_path=public as $$
declare v_order_id uuid; v_result jsonb; v_count integer:=0;
begin
  for v_order_id in select id from public.orders where service_type::text='crunchyroll'
    and payment_status='paid' and status::text='awaiting_restock'
    order by created_at,id for update skip locked loop
    v_result:=public.allocate_best_slot(v_order_id);
    if coalesce((v_result->>'assigned')::boolean,false) then v_count:=v_count+1; end if;
  end loop;
  return v_count;
end $$;

create or replace function public.fill_crunchyroll_waitlist_on_stock()
returns trigger language plpgsql set search_path=public as $$
begin
  if new.service_type::text='crunchyroll' and new.is_active and new.archived_at is null
    and new.subscription_expires_at>now() then perform public.fill_crunchyroll_waitlist(); end if;
  return new;
end $$;
create trigger fill_crunchyroll_waitlist_on_stock after insert or update of
  subscription_expires_at,is_active,archived_at,operational_status,integrity_status
  on public.email_accounts for each row execute function public.fill_crunchyroll_waitlist_on_stock();

revoke all on function public.try_renew_crunchyroll_profile(uuid),public.allocate_best_slot(uuid),
  public.fill_crunchyroll_waitlist() from public,anon,authenticated;
grant execute on function public.allocate_best_slot(uuid),public.fill_crunchyroll_waitlist() to service_role;
alter function public.assign_order_to_available_account(uuid) set search_path=public,extensions;
