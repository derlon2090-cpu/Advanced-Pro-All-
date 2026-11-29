alter table public.salla_product_mappings
  add column loyalty_points integer not null default 50 check (loyalty_points between 0 and 1000000);
alter table public.system_settings
  add column points_redeem_threshold integer not null default 500 check (points_redeem_threshold > 0),
  add column points_redeem_discount_amount numeric(10,2) not null default 15 check (points_redeem_discount_amount > 0),
  add column review_bonus_points integer not null default 25 check (review_bonus_points between 0 and 1000000),
  add column points_reward_tiers jsonb not null default '[{"id":"tier-1","points":250,"amount":10},{"id":"tier-2","points":500,"amount":25},{"id":"tier-3","points":1000,"amount":60}]';

create function public.loyalty_phone(p_value text) returns text
language sql immutable set search_path = public as $$
  select case when digits ~ '^(00966|966|0)?5[0-9]{8}$' then '966' || right(digits, 9) end
  from (select regexp_replace(translate(coalesce(p_value, ''), '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹', '01234567890123456789'), '[^0-9]', '', 'g') as digits) s
$$;

alter table public.orders
  add column loyalty_items jsonb,
  add column loyalty_phone text generated always as (public.loyalty_phone(customer_phone)) stored;
create index orders_loyalty_phone_idx on public.orders (loyalty_phone, created_at desc) where loyalty_phone is not null;
create index orders_loyalty_login_idx on public.orders (loyalty_phone, order_number) where loyalty_phone is not null;

create table public.customer_points_ledger (
  id uuid primary key default gen_random_uuid(),
  customer_phone text not null,
  customer_name text,
  order_id uuid,
  order_number text,
  product_id text,
  points_delta integer not null check (points_delta <> 0),
  reason_type text not null check (reason_type in ('ORDER_PURCHASE', 'ORDER_REVIEW', 'COUPON_REDEEMED', 'ORDER_CANCELLED', 'ADMIN_ADJUSTMENT')),
  reason_ar text not null,
  coupon_code text unique,
  admin_actor text,
  created_at timestamptz not null default now()
);
create index customer_points_ledger_phone_idx on public.customer_points_ledger (customer_phone, created_at desc);

create table public.loyalty_redemptions (
  id uuid primary key,
  customer_phone text not null,
  customer_name text,
  salla_customer_id text not null,
  tier_id text not null,
  points integer not null check (points > 0),
  amount numeric(10,2) not null check (amount > 0),
  coupon_code text not null unique,
  expiry_date date not null,
  status text not null default 'pending' check (status in ('pending','issued','failed')),
  salla_coupon_id text,
  claim_id uuid not null,
  claim_until timestamptz not null default (now() + interval '45 seconds'),
  created_at timestamptz not null default now()
);
create unique index loyalty_pending_phone_idx on public.loyalty_redemptions (customer_phone) where status = 'pending';
create index loyalty_redemptions_phone_idx on public.loyalty_redemptions (customer_phone, created_at desc);

create table public.loyalty_login_limits (
  key text primary key,
  attempts integer not null,
  window_start timestamptz not null
);
create table public.loyalty_salla_revocations (
  salla_order_id text primary key,
  payment_status text not null
);

alter table public.customer_points_ledger enable row level security;
alter table public.loyalty_redemptions enable row level security;
alter table public.loyalty_login_limits enable row level security;
alter table public.loyalty_salla_revocations enable row level security;
revoke all on public.customer_points_ledger, public.loyalty_redemptions,
  public.loyalty_login_limits, public.loyalty_salla_revocations from public, anon, authenticated;

create function public.loyalty_lock(p_phone text) returns void
language sql set search_path = public as $$
  select pg_advisory_xact_lock(hashtextextended('loyalty:' || p_phone, 0))
$$;

create function public.loyalty_balance(p_phone text) returns bigint
language sql stable set search_path = public as $$
  select coalesce(sum(points_delta),0) from public.customer_points_ledger where customer_phone = p_phone
$$;

create function public.loyalty_order_ledger() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_name text;
begin
  if new.payment_status in ('cancelled','canceled','refunded') or new.status::text = 'cancelled' then
    -- Reverse the original credits even if an administrator corrected the order phone.
    for v_name in select distinct customer_phone from public.customer_points_ledger
      where order_id = new.id and reason_type in ('ORDER_PURCHASE','ORDER_REVIEW') order by customer_phone
    loop
      perform public.loyalty_lock(v_name);
      insert into public.customer_points_ledger
        (customer_phone,customer_name,order_id,order_number,points_delta,reason_type,reason_ar)
      select customer_phone, max(customer_name), new.id, new.order_number, -sum(points_delta)::integer,
        'ORDER_CANCELLED', 'إلغاء أو استرجاع طلب #' || new.order_number
      from public.customer_points_ledger where order_id = new.id and customer_phone = v_name
        and reason_type in ('ORDER_PURCHASE','ORDER_REVIEW') group by customer_phone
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
  insert into public.customer_points_ledger
    (customer_phone,customer_name,order_id,order_number,product_id,points_delta,reason_type,reason_ar)
  select new.loyalty_phone, v_name, new.id, new.order_number, item.product_id, item.points,
    'ORDER_PURCHASE', 'شراء ' || coalesce(item.title,new.product_name,'منتج رقمي')
  from jsonb_to_recordset(new.loyalty_items) as item(product_id text,title text,points integer)
  where item.points > 0 on conflict do nothing;
  return new;
end $$;

create trigger orders_loyalty_ledger after insert or update of status, payment_status, loyalty_items, customer_phone
  on public.orders for each row execute function public.loyalty_order_ledger();
create unique index customer_points_cancel_phone_once_idx on public.customer_points_ledger (order_id,customer_phone)
  where reason_type = 'ORDER_CANCELLED';
create unique index customer_points_order_once_idx on public.customer_points_ledger (order_id, reason_type, coalesce(product_id, ''))
  where reason_type in ('ORDER_PURCHASE', 'ORDER_REVIEW');

create function public.loyalty_order_review() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_order public.orders%rowtype;
  v_points integer;
begin
  select * into v_order from public.orders where id = new.order_id for update;
  if v_order.loyalty_phone is null or v_order.payment_status not in ('paid','completed') or v_order.status::text = 'cancelled' then
    return new;
  end if;
  perform public.loyalty_lock(v_order.loyalty_phone);
  select review_bonus_points into v_points from public.system_settings where singleton;
  -- A zero-point award still consumes the one-time review opportunity via the review itself.
  if v_points > 0 then
    insert into public.customer_points_ledger (customer_phone,customer_name,order_id,order_number,points_delta,reason_type,reason_ar)
    values (v_order.loyalty_phone,new.customer_name,new.order_id,new.order_number,v_points,'ORDER_REVIEW','تقييم طلب #' || new.order_number)
    on conflict do nothing;
  end if;
  return new;
end $$;
create trigger review_loyalty_ledger after insert on public.order_reviews
  for each row execute function public.loyalty_order_review();

create function public.loyalty_snapshot(p_items jsonb) returns jsonb
language sql stable set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('product_id', product_id, 'title', title, 'points', points)), '[]'::jsonb)
  from (
    select item.id as product_id, coalesce(max(mapping.product_title),max(item.title)) as title,
      (coalesce(mapping.loyalty_points,50) * least(sum(greatest(1,least(item.quantity,100))),100))::integer as points
    from jsonb_to_recordset(p_items) as item(id text,title text,quantity integer)
    left join public.salla_product_mappings mapping on mapping.salla_product_id = item.id
    group by item.id,mapping.loyalty_points
  ) s
$$;

create function public.loyalty_ingest_salla_order(
  p_event_id text, p_merchant_id text, p_store_name text, p_order_id text,
  p_order_number text, p_customer_id text, p_customer_name text, p_customer_phone text,
  p_product_name text, p_service_type public.service_category_enum, p_duration_days integer,
  p_has_warranty boolean, p_warranty_days integer, p_acknowledgment_text text, p_items jsonb
) returns uuid language plpgsql security definer set search_path = public as $$
declare v_order_id uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('salla-order:' || p_order_id,0));
  if exists(select 1 from public.loyalty_salla_revocations where salla_order_id=p_order_id) then return null; end if;
  v_order_id := public.ingest_salla_paid_order(p_event_id,p_merchant_id,p_store_name,p_order_id,p_order_number,
    p_customer_id,p_customer_name,p_customer_phone,p_product_name,p_service_type,p_duration_days,
    p_has_warranty,p_warranty_days,p_acknowledgment_text);
  update public.orders set loyalty_items = public.loyalty_snapshot(p_items)
    where id = v_order_id and loyalty_items is null and salla_event_id = p_event_id;
  return v_order_id;
end $$;

create function public.loyalty_revoke_salla_order(p_salla_order_id text,p_payment_status text)
returns table(order_id uuid,released boolean) language plpgsql security definer set search_path=public as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('salla-order:' || p_salla_order_id,0));
  insert into public.loyalty_salla_revocations values (p_salla_order_id,p_payment_status) on conflict do nothing;
  if not found then
    return query select id,false from public.orders where salla_order_id=p_salla_order_id;
    return;
  end if;
  return query select * from public.revoke_salla_order(p_salla_order_id,p_payment_status);
end $$;

create function public.loyalty_create_manual_order(p_fields jsonb,p_assign boolean,p_note text,p_product_id text)
returns jsonb language plpgsql security definer set search_path=public as $$
declare v_result jsonb;
begin
  if p_product_id is not null and not exists(select 1 from public.salla_product_mappings where salla_product_id=p_product_id) then
    return jsonb_build_object('code','INVALID_PRODUCT');
  end if;
  v_result := public.admin_create_manual_order(p_fields,p_assign,p_note);
  if v_result->>'code' = 'OK' then
    update public.orders set loyalty_items = public.loyalty_snapshot(jsonb_build_array(
      jsonb_build_object('id',p_product_id,'title',p_fields->>'product_name','quantity',1)))
    where id = (v_result->>'id')::uuid;
  end if;
  return v_result;
end $$;

create function public.loyalty_login(p_phone text,p_order_number text,p_ip_hash text) returns jsonb
language plpgsql security definer set search_path=public as $$
declare v_limit record; v_count integer; v_name text;
begin
  if p_phone is null or public.loyalty_phone(p_phone) is distinct from p_phone then return '{"code":"INVALID"}'; end if;
  -- Consume the IP budget first and bound the number of phone buckets any source can create.
  for v_limit in select * from (values ('ip:' || p_ip_hash, 24),('phone:' || p_phone,6)) as limits(key,budget)
  loop
    insert into public.loyalty_login_limits as l values (v_limit.key,1,now())
    on conflict (key) do update set
      attempts=case when l.window_start <= now()-interval '15 minutes' then 1 else least(l.attempts+1, v_limit.budget+1) end,
      window_start=case when l.window_start <= now()-interval '15 minutes' then now() else l.window_start end
    returning attempts into v_count;
    if v_count > v_limit.budget then return '{"code":"LIMITED"}'; end if;
  end loop;
  select c.name into v_name from public.orders o left join public.customers c on c.id=o.customer_id
    where o.loyalty_phone=p_phone and o.order_number=p_order_number limit 1;
  if not found then return '{"code":"INVALID"}'; end if;
  return jsonb_build_object('code','OK','name',v_name);
end $$;

create function public.loyalty_admin_adjust(p_order_id uuid,p_points integer,p_reason text,p_actor text)
returns bigint language plpgsql security definer set search_path=public as $$
declare v_order public.orders%rowtype; v_name text;
begin
  select * into v_order from public.orders where id=p_order_id for update;
  if v_order.loyalty_phone is null or p_points is null or p_points=0 or abs(p_points::bigint)>1000000
    or coalesce(length(btrim(p_reason)),0)<3 then return null; end if;
  perform public.loyalty_lock(v_order.loyalty_phone);
  select name into v_name from public.customers where id=v_order.customer_id;
  insert into public.customer_points_ledger
    (customer_phone,customer_name,points_delta,reason_type,reason_ar,admin_actor)
  values (v_order.loyalty_phone,v_name,p_points,'ADMIN_ADJUSTMENT',left(btrim(p_reason),500),p_actor);
  return public.loyalty_balance(v_order.loyalty_phone);
end $$;

create function public.loyalty_admin_balances(p_orders uuid[]) returns jsonb
language sql stable security definer set search_path=public as $$
  select coalesce(jsonb_object_agg(id,public.loyalty_balance(loyalty_phone)), '{}')
  from public.orders where id=any(p_orders) and loyalty_phone is not null
$$;

create function public.loyalty_review_order(p_phone text,p_order_id uuid,p_rating integer,p_comment text)
returns boolean language plpgsql security definer set search_path=public as $$
declare v_order public.orders%rowtype; v_name text;
begin
  select * into v_order from public.orders where id=p_order_id and loyalty_phone=p_phone
    and payment_status in ('paid','completed') and status::text in ('active','delivered','follow_up_complete','expired','suspended','suspended_security');
  if not found then return false; end if;
  select name into v_name from public.customers where id=v_order.customer_id;
  insert into public.order_reviews(order_id,order_number,customer_name,product_name,rating,comment)
  values (v_order.id,v_order.order_number,v_name,coalesce(v_order.product_name,'منتج رقمي'),p_rating,left(p_comment,1000))
  on conflict(order_id) do nothing;
  return found;
end $$;

create function public.loyalty_hub(p_phone text) returns jsonb
language sql stable security definer set search_path=public as $$
  with customer_orders as materialized (
    select o.id,o.order_number,o.product_name,o.service_type,o.payment_status,o.status,o.created_at,
      o.expires_at,o.warranty_expires_at,o.has_warranty,o.security_strikes,o.customer_device_resets_used,
      o.tracking_token,o.renewal_url,c.name as customer_name,
      exists(select 1 from public.order_reviews r where r.order_id=o.id) as reviewed,
      coalesce((select sum(l.points_delta) from public.customer_points_ledger l
        where l.customer_phone=p_phone and l.order_id=o.id and l.reason_type in ('ORDER_PURCHASE','ORDER_REVIEW','ORDER_CANCELLED')),0) as earned_points
    from public.orders o left join public.customers c on c.id=o.customer_id
    where o.loyalty_phone=p_phone
  )
  select jsonb_build_object(
    'orders', coalesce((select jsonb_agg(to_jsonb(o) order by created_at desc) from customer_orders o),'[]'),
    'violations', (select count(*) from public.customer_evidence_logs e join customer_orders o on o.id=e.order_id where e.is_violation),
    'total_points', public.loyalty_balance(p_phone),
    'pending', (select jsonb_build_object('id',id,'tier_id',tier_id,'points',points) from public.loyalty_redemptions where customer_phone=p_phone and status='pending'),
    'coupons', coalesce((select jsonb_agg(to_jsonb(c) order by created_at desc) from
      (select id,coupon_code,expiry_date,amount,points,created_at from public.loyalty_redemptions
       where customer_phone=p_phone and status='issued') c),'[]'),
    'ledger', coalesce((select jsonb_agg(to_jsonb(l) order by created_at desc) from
      (select id,order_number,points_delta,reason_type,reason_ar,coupon_code,created_at from public.customer_points_ledger
       where customer_phone=p_phone order by created_at desc limit 30) l),'[]'),
    'settings', (select jsonb_build_object('tiers',points_reward_tiers,'review_bonus',review_bonus_points,
      'store_url',renewal_store_url,'legacy_points',points_redeem_threshold,'legacy_amount',points_redeem_discount_amount)
      from public.system_settings where singleton)
  )
$$;

create function public.loyalty_reserve(p_phone text,p_tier text,p_request uuid,p_code text,p_claim uuid,p_customer text)
returns jsonb language plpgsql security definer set search_path=public as $$
declare v_row public.loyalty_redemptions%rowtype; v_tier jsonb; v_customer text; v_name text;
begin
  perform public.loyalty_lock(p_phone);
  select * into v_row from public.loyalty_redemptions where id=p_request;
  if found and (v_row.customer_phone<>p_phone or v_row.tier_id<>p_tier) then return '{"code":"INVALID"}'; end if;
  if v_row.status='issued' then return jsonb_build_object('code','ISSUED','redemption',to_jsonb(v_row)); end if;
  if v_row.status='failed' then return '{"code":"FAILED"}'; end if;
  if v_row.id is null then
    if exists(select 1 from public.loyalty_redemptions where customer_phone=p_phone and status='pending') then return '{"code":"BUSY"}'; end if;
    select tier into v_tier from public.system_settings s cross join lateral jsonb_array_elements(s.points_reward_tiers) tier
      where s.singleton and tier->>'id'=p_tier;
    if not found then return '{"code":"INVALID"}'; end if;
    if public.loyalty_balance(p_phone)<(v_tier->>'points')::integer then return '{"code":"INSUFFICIENT"}'; end if;
    select c.salla_customer_id,c.name into v_customer,v_name from public.orders o join public.customers c on c.id=o.customer_id
      where o.loyalty_phone=p_phone and c.salla_customer_id ~ '^[1-9][0-9]*$' order by o.created_at desc limit 1;
    v_customer := coalesce(v_customer, nullif(p_customer,''));
    if v_customer is null then return '{"code":"NO_SALLA_CUSTOMER"}'; end if;
    insert into public.loyalty_redemptions
      (id,customer_phone,customer_name,salla_customer_id,tier_id,points,amount,coupon_code,expiry_date,claim_id)
    values (p_request,p_phone,v_name,v_customer,p_tier,(v_tier->>'points')::integer,(v_tier->>'amount')::numeric,
      p_code,(now() at time zone 'Asia/Riyadh')::date+30,p_claim) returning * into v_row;
    return jsonb_build_object('code','RESERVED','redemption',to_jsonb(v_row));
  end if;
  if v_row.claim_until>now() then return '{"code":"BUSY"}'; end if;
  update public.loyalty_redemptions set claim_id=p_claim,claim_until=now()+interval '45 seconds'
    where id=p_request returning * into v_row;
  return jsonb_build_object('code','RETRY','redemption',to_jsonb(v_row));
end $$;

create function public.loyalty_finish(p_phone text,p_request uuid,p_claim uuid,p_salla_id text)
returns boolean language plpgsql security definer set search_path=public as $$
declare v_row public.loyalty_redemptions%rowtype;
begin
  perform public.loyalty_lock(p_phone);
  select * into v_row from public.loyalty_redemptions where id=p_request and customer_phone=p_phone;
  if v_row.status='issued' then return true; end if;
  if v_row.status is distinct from 'pending' or v_row.claim_id<>p_claim then return false; end if;
  if p_salla_id is null then
    update public.loyalty_redemptions set status='failed' where id=p_request;
    return true;
  end if;
  update public.loyalty_redemptions set status='issued',salla_coupon_id=p_salla_id where id=p_request;
  insert into public.customer_points_ledger
    (customer_phone,customer_name,points_delta,reason_type,reason_ar,coupon_code)
  values (p_phone,v_row.customer_name,-v_row.points,'COUPON_REDEEMED','استبدال النقاط بخصم ' || v_row.amount || ' ريال',v_row.coupon_code);
  insert into public.admin_notifications(dedupe_key,category,severity,title,message,source)
  values ('loyalty:' || p_request,'system','success','استبدال نقاط الولاء',
    'أُصدر كود مكافأة بقيمة ' || v_row.amount || ' ريال للعميل ' || coalesce(v_row.customer_name,p_phone),'loyalty');
  return true;
end $$;

create function public.loyalty_cleanup_login_limits() returns bigint
language plpgsql security definer set search_path=public as $$
declare v_count bigint;
begin
  delete from public.loyalty_login_limits where window_start < now()-interval '1 day';
  get diagnostics v_count = row_count;
  return v_count;
end $$;

do $$
declare v_function regprocedure;
begin
  for v_function in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='public' and p.proname like 'loyalty\_%'
  loop
    execute format('revoke all on function %s from public, anon, authenticated',v_function);
    execute format('grant execute on function %s to service_role',v_function);
  end loop;
end $$;
