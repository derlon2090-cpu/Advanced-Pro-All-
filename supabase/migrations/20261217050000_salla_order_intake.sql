begin;

alter table public.orders add column if not exists salla_customer_snapshot jsonb not null default '{}'::jsonb;
alter table public.orders add column if not exists salla_status text;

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

create or replace function public.ingest_salla_paid_order(
  p_event_id text, p_merchant_id text, p_store_name text, p_order_id text,
  p_order_number text, p_customer_id text, p_customer_name text, p_customer_phone text,
  p_product_name text, p_service_type public.service_category_enum, p_duration_days integer default 30,
  p_has_warranty boolean default true, p_warranty_days integer default 30,
  p_acknowledgment_text text default null
) returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_store_id uuid;
  v_customer_id uuid;
  v_order_id uuid;
  v_duration integer := greatest(coalesce(p_duration_days, 30), 1);
  v_has_warranty boolean := coalesce(p_has_warranty, true);
  v_warranty_days integer := case when coalesce(p_has_warranty, true) then greatest(coalesce(p_warranty_days, 30), 1) else 0 end;
  v_acknowledgment text := coalesce(nullif(btrim(p_acknowledgment_text), ''), case when coalesce(p_has_warranty, true) then
    E'يشمل الضمان التوقف المفاجئ طوال المدة المحددة.\nيُلغى الضمان عند تغيير البريد أو كلمة المرور أو مشاركة الحساب.\nيتم التعويض بعد التحقق من الالتزام بشروط الاستخدام.'
  else
    E'يُسلّم المنتج بحالة سليمة وقت الشراء.\nهذا المنتج تسليم لمرة واحدة ولا يشمله التعويض بعد التسليم.\nيتحمل العميل مسؤولية حفظ بيانات المنتج بعد استلامه.'
  end);
begin
  insert into public.webhook_receipts(source, event_id) values ('salla', p_event_id)
  on conflict(source, event_id) do nothing;
  if not found then
    select o.id into v_order_id from public.orders o where o.salla_event_id = p_event_id;
    return v_order_id;
  end if;

  insert into public.stores(salla_merchant_id, name) values (p_merchant_id, coalesce(p_store_name, 'Salla'))
  on conflict(salla_merchant_id) do update set name = excluded.name returning id into v_store_id;
  insert into public.customers(store_id, salla_customer_id, name) values (v_store_id, p_customer_id, p_customer_name)
  on conflict(store_id, salla_customer_id) do update set name = excluded.name returning id into v_customer_id;

  insert into public.orders(
    store_id, customer_id, salla_order_id, order_number, product_name, payment_status, status,
    access_token_hash, access_token_expires_at, salla_reference_id, salla_event_id, service_type, customer_phone,
    duration_days, starts_at, expires_at, has_warranty, warranty_days, warranty_expires_at, acknowledgment_text
  ) values (
    v_store_id, v_customer_id, p_order_id, p_order_number, p_product_name, 'paid', 'received',
    encode(digest(gen_random_bytes(32), 'sha256'), 'hex'), now() + interval '30 days', p_order_id, p_event_id,
    p_service_type, p_customer_phone, v_duration, now(), now() + make_interval(days => v_duration),
    v_has_warranty, v_warranty_days,
    case when v_has_warranty then now() + make_interval(days => v_warranty_days) else null end,
    v_acknowledgment
  )
  on conflict(store_id, salla_order_id) do update set
    updated_at = now(),
    payment_status = 'paid',
    customer_id = excluded.customer_id,
    customer_phone = coalesce(nullif(excluded.customer_phone,''), orders.customer_phone),
    product_name = coalesce(nullif(excluded.product_name,''), orders.product_name),
    service_type = excluded.service_type,
    salla_event_id = excluded.salla_event_id,
    duration_days = excluded.duration_days,
    starts_at = excluded.starts_at,
    expires_at = excluded.expires_at,
    has_warranty = excluded.has_warranty,
    warranty_days = excluded.warranty_days,
    warranty_expires_at = excluded.warranty_expires_at,
    acknowledgment_text = excluded.acknowledgment_text
  where orders.payment_status = 'pending'
  returning id into v_order_id;
  if v_order_id is null then
    select id into v_order_id from public.orders where store_id=v_store_id and salla_order_id=p_order_id;
  end if;
  return v_order_id;
end $$;


commit;
