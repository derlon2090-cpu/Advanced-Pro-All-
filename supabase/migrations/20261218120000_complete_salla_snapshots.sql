begin;
set local lock_timeout='3s';

create or replace function public.record_salla_order_snapshot(
  p_merchant_id text, p_order_id text, p_order_number text, p_status text,
  p_customer jsonb, p_product text, p_service public.service_category_enum, p_portal text
) returns uuid language plpgsql set search_path = public, pg_temp as $$
declare
  v_store uuid;
  v_order uuid;
  v_customer uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('salla-order:' || p_order_id,0));
  if exists(select 1 from public.loyalty_salla_revocations where salla_order_id=p_order_id) then
    return null;
  end if;
  insert into public.stores(salla_merchant_id,name) values(p_merchant_id,'Salla')
  on conflict(salla_merchant_id) do nothing;
  select id into strict v_store from public.stores where salla_merchant_id=p_merchant_id;

  if nullif(p_customer->>'id','') is not null then
    insert into public.customers(store_id,salla_customer_id,name,email)
    values(v_store,p_customer->>'id',p_customer->>'name',p_customer->>'email')
    on conflict(store_id,salla_customer_id) do update set
      name=coalesce(excluded.name,customers.name), email=coalesce(excluded.email,customers.email)
    returning id into v_customer;
  end if;

  insert into public.orders(store_id,customer_id,salla_order_id,order_number,reference_id,salla_reference_id,
    salla_status,salla_customer_snapshot,customer_phone,customer_email,product_name,service_type,portal_type,
    payment_status,status,access_token_hash,access_token_expires_at)
  values(v_store,v_customer,p_order_id,p_order_number,p_order_number,p_order_number,nullif(p_status,''),p_customer,
    p_customer->>'phone',p_customer->>'email',nullif(p_product,''),p_service,p_portal,
    'pending','received',replace(gen_random_uuid()::text || gen_random_uuid()::text,'-',''),now())
  on conflict(store_id,salla_order_id) do update set
    product_name=coalesce(nullif(orders.product_name,''),excluded.product_name),
    service_type=case when nullif(orders.product_name,'') is null and excluded.product_name is not null
      and orders.status='received' and orders.payment_status='pending' then excluded.service_type else orders.service_type end,
    portal_type=case when nullif(orders.product_name,'') is null and excluded.product_name is not null
      and orders.status='received' and orders.payment_status='pending' then excluded.portal_type else orders.portal_type end,
    salla_status=coalesce(excluded.salla_status,orders.salla_status),
    salla_customer_snapshot=orders.salla_customer_snapshot || excluded.salla_customer_snapshot,
    customer_id=coalesce(excluded.customer_id,orders.customer_id),
    customer_email=coalesce(excluded.customer_email,orders.customer_email),
    reference_id=case when excluded.reference_id <> excluded.salla_order_id then excluded.reference_id else orders.reference_id end,
    salla_reference_id=case when excluded.salla_reference_id <> excluded.salla_order_id then excluded.salla_reference_id else orders.salla_reference_id end,
    order_number=case when orders.order_number=orders.salla_order_id then excluded.order_number else orders.order_number end,
    updated_at=now()
  returning id into v_order;
  return v_order;
end $$;
revoke all on function public.record_salla_order_snapshot(text,text,text,text,jsonb,text,public.service_category_enum,text) from public, anon, authenticated;
grant execute on function public.record_salla_order_snapshot(text,text,text,text,jsonb,text,public.service_category_enum,text) to service_role;

-- Only historical intake for this merchant and the approved monthly product.
update public.orders o set portal_type='main',portal_url='https://advpro.app'
from public.stores s where s.id=o.store_id and s.salla_merchant_id='1879140225'
  and o.product_name='اشتراك جيمني برو شهر | على ايميلك | Gemini Pro (عرض لفترة محدودة)'
  and o.portal_type='none' and o.status='received' and o.payment_status='pending';
commit;
