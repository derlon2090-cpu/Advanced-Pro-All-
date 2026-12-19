create or replace function public.loyalty_snapshot(p_items jsonb) returns jsonb
language sql stable set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('product_id', product_id, 'title', title, 'points', points, 'points_per_item', 5)), '[]'::jsonb)
  from (
    select item.id as product_id, coalesce(max(mapping.product_title),max(item.title)) as title,
      (5 * sum(greatest(1,item.quantity)))::integer as points
    from jsonb_to_recordset(p_items) as item(id text,title text,quantity integer)
    left join public.salla_product_mappings mapping on mapping.salla_product_id = item.id
    group by item.id
  ) s
$$;

create or replace function public.loyalty_order_ledger() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_name text;
  v_bonus integer;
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
  if new.loyalty_phone is null or new.loyalty_items is null or new.payment_status not in ('paid','completed')
    or (new.status::text not in ('active','delivered','follow_up_complete') and new.salla_order_id not like 'manual:%') then
    return new;
  end if;
  perform public.loyalty_lock(new.loyalty_phone);
  select name into v_name from public.customers where id = new.customer_id;
  -- Historical snapshots keep their original membership rules.
  v_bonus := case when new.loyalty_items @> '[{"points_per_item":5}]'::jsonb then 0
    else public.loyalty_membership_bonus(public.loyalty_membership_orders(new.loyalty_phone)) end;
  insert into public.customer_points_ledger
    (customer_phone,customer_name,order_id,order_number,product_id,points_delta,reason_type,reason_ar)
  select new.loyalty_phone, v_name, new.id, new.order_number, item.product_id, round(item.points::numeric * (100+v_bonus)/100)::integer,
    'ORDER_PURCHASE', 'شراء ' || coalesce(item.title,new.product_name,'منتج رقمي') ||
      case when v_bonus>0 then ' · مكافأة العضوية +' || v_bonus || '%' else '' end
  from jsonb_to_recordset(new.loyalty_items) as item(product_id text,title text,points integer)
  where item.points > 0 on conflict do nothing;
  return new;
end $$;
