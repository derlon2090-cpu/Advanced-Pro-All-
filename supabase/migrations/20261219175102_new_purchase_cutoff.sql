alter table public.orders
  add column if not exists loyalty_ordered_at timestamptz,
  add column if not exists loyalty_fulfilled boolean not null default false,
  add column if not exists loyalty_paid boolean not null default false;

-- Preserve fulfillment across out-of-order payment and status notifications.
create or replace function public.loyalty_capture_fulfillment() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if new.loyalty_ordered_at is null and new.salla_customer_snapshot->>'order_created_at' is not null then
    new.loyalty_ordered_at := (new.salla_customer_snapshot->>'order_created_at')::timestamptz;
  end if;
  if lower(trim(new.salla_status)) in ('completed','delivered','تم التنفيذ') then
    new.loyalty_fulfilled := true;
  end if;
  return new;
end $$;
revoke all on function public.loyalty_capture_fulfillment() from public, anon, authenticated;

create or replace trigger loyalty_capture_fulfillment
before insert or update of salla_status on public.orders
for each row execute function public.loyalty_capture_fulfillment();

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

create or replace function public.loyalty_order_ledger() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_name text;
  cutoff constant timestamptz := timestamptz '2026-12-19 13:51:02+00';
begin
  if new.payment_status in ('cancelled','canceled','refunded') or new.status::text = 'cancelled' then
    -- Reverse the original credits even if an administrator corrected the order phone.
    for v_name in select distinct customer_phone from public.customer_points_ledger
      where order_id = new.id and reason_type in ('ORDER_PURCHASE','ORDER_REVIEW','REFERRAL_COMPLETED') order by customer_phone
    loop
      perform public.loyalty_lock(v_name);
      insert into public.customer_points_ledger
        (customer_phone,customer_name,order_id,order_number,points_delta,reason_type,reason_ar)
      select customer_phone, max(customer_name), new.id, case when bool_or(reason_type<>'REFERRAL_COMPLETED') then new.order_number end, -sum(points_delta)::integer,
        'ORDER_CANCELLED', case when bool_and(reason_type='REFERRAL_COMPLETED') then 'إلغاء مكافأة دعوة صديق'
          else 'إلغاء أو استرجاع طلب #' || new.order_number end
      from public.customer_points_ledger where order_id = new.id and customer_phone = v_name
        and reason_type in ('ORDER_PURCHASE','ORDER_REVIEW','REFERRAL_COMPLETED') group by customer_phone
      on conflict do nothing;
    end loop;
    return new;
  end if;
  -- Refunds above must still reverse purchases credited before launch.
  if new.created_at < cutoff or (new.salla_order_id not like 'manual:%' and
    (not new.loyalty_paid or not new.loyalty_fulfilled or new.loyalty_ordered_at is null or new.loyalty_ordered_at < cutoff)) then
    return new;
  end if;
  if new.loyalty_phone is null or new.loyalty_items is null or new.payment_status not in ('paid','completed')
    or (new.salla_order_id like 'manual:%' and new.status::text not in ('active','delivered','follow_up_complete'))
    or new.salla_status in ('cancelled','canceled','refunded') then
    return new;
  end if;
  perform public.loyalty_lock(new.loyalty_phone);
  select name into v_name from public.customers where id = new.customer_id;
  insert into public.customer_points_ledger
    (customer_phone,customer_name,order_id,order_number,product_id,points_delta,reason_type,reason_ar)
  select new.loyalty_phone, v_name, new.id, new.order_number, item.product_id, item.points,
    'ORDER_PURCHASE', 'شراء ' || coalesce(item.title,new.product_name,'منتج رقمي')
  from jsonb_to_recordset(new.loyalty_items) as item(product_id text,title text,points integer)
  where item.points > 0 on conflict do nothing;
  return new;
end $$;

create or replace trigger orders_loyalty_ledger
after insert or update of status, payment_status, salla_status, loyalty_items, customer_phone,
  loyalty_paid, loyalty_ordered_at on public.orders
for each row execute function public.loyalty_order_ledger();
