-- Require proof of the customer's registered phone before a new device can be bound.
-- The comparison and attempt counter stay inside Postgres so concurrent requests
-- cannot bypass the five-attempt limit.
create table if not exists public.order_phone_verification_locks (
  order_id uuid primary key references public.orders(id) on delete cascade,
  failed_attempts integer not null default 0 check (failed_attempts between 0 and 5),
  locked_until timestamptz,
  updated_at timestamptz not null default now()
);
alter table public.order_phone_verification_locks enable row level security;
revoke all on public.order_phone_verification_locks from public, anon, authenticated;

alter table public.admin_notifications drop constraint if exists admin_notifications_category_check;
alter table public.admin_notifications add constraint admin_notifications_category_check
  check (category in ('security','action','orders','reviews','warranty','inventory','system'));

create or replace function public.verify_order_phone_last4(p_order_id uuid, p_last4 text)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_now timestamptz := clock_timestamp();
  v_phone text;
  v_order_number text;
  v_state public.order_phone_verification_locks%rowtype;
  v_failures integer;
  v_locked_until timestamptz;
begin
  select regexp_replace(translate(coalesce(customer_phone,''),'٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹','01234567890123456789'),'[^0-9]','','g'),
         order_number
    into v_phone, v_order_number
    from public.orders where id = p_order_id;
  if not found or length(v_phone) < 4 then
    return jsonb_build_object('status','unavailable');
  end if;

  insert into public.order_phone_verification_locks(order_id) values (p_order_id)
    on conflict (order_id) do nothing;
  select * into v_state from public.order_phone_verification_locks
    where order_id = p_order_id for update;

  if v_state.locked_until > v_now then
    return jsonb_build_object('status','locked','retry_after',
      greatest(1,ceil(extract(epoch from v_state.locked_until-v_now))::integer));
  end if;

  if p_last4 ~ '^[0-9]{4}$' and right(v_phone,4) = p_last4 then
    update public.order_phone_verification_locks
      set failed_attempts=0,locked_until=null,updated_at=v_now where order_id=p_order_id;
    return jsonb_build_object('status','verified');
  end if;

  v_failures := case when v_state.locked_until is not null and v_state.locked_until <= v_now
    then 1 else least(5,v_state.failed_attempts+1) end;
  v_locked_until := case when v_failures >= 5 then v_now + interval '30 minutes' end;
  update public.order_phone_verification_locks
    set failed_attempts=v_failures,locked_until=v_locked_until,updated_at=v_now where order_id=p_order_id;

  if v_locked_until is not null then
    insert into public.admin_notifications
      (dedupe_key,category,severity,title,message,source,entity_type,entity_id,action_tab,action_ref_id,is_read,read_at,updated_at)
    values
      ('phone-last4-lock:'||p_order_id::text||':'||extract(epoch from v_locked_until)::bigint,
       'security','critical','قفل تحقق أمني بعد 5 محاولات فاشلة',
       'تم قفل التحقق للطلب #'||ltrim(v_order_number,'#')||' لمدة 30 دقيقة بعد محاولات تخمين آخر 4 أرقام.',
       'phone-verification-security','order',p_order_id,'orders',p_order_id::text,false,null,v_now)
    on conflict (dedupe_key) do update set is_read=false,read_at=null,updated_at=excluded.updated_at;
    return jsonb_build_object('status','locked','retry_after',1800,'attempts_remaining',0);
  end if;
  return jsonb_build_object('status','invalid','attempts_remaining',5-v_failures);
end $$;
revoke all on function public.verify_order_phone_last4(uuid,text) from public, anon, authenticated;
grant execute on function public.verify_order_phone_last4(uuid,text) to service_role;

create or replace function public.notify_admin_new_order()
returns trigger language plpgsql security definer set search_path=public as $$
begin
  insert into public.admin_notifications
    (dedupe_key,category,severity,title,message,source,entity_type,entity_id,action_tab,action_ref_id)
  values ('new-order:'||new.id::text,'orders','success','طلب جديد وصل',
    'الطلب #'||ltrim(new.order_number,'#')||' • '||coalesce(new.product_name,new.service_type::text,'منتج رقمي'),
    'order-created','order',new.id,'orders',new.id::text)
  on conflict (dedupe_key) do nothing;
  return new;
end $$;
drop trigger if exists notify_admin_new_order on public.orders;
create trigger notify_admin_new_order after insert on public.orders
for each row execute function public.notify_admin_new_order();

create or replace function public.notify_admin_new_review()
returns trigger language plpgsql security definer set search_path=public as $$
begin
  insert into public.admin_notifications
    (dedupe_key,category,severity,title,message,source,entity_type,entity_id,action_tab,action_ref_id)
  values ('new-review:'||new.id::text,'reviews','success','تقييم عميل جديد',
    'الطلب #'||ltrim(new.order_number,'#')||' • '||new.rating::text||' من 5',
    'customer-review','order',new.order_id,'reviews',new.order_id::text)
  on conflict (dedupe_key) do nothing;
  return new;
end $$;
drop trigger if exists notify_admin_new_review on public.order_reviews;
create trigger notify_admin_new_review after insert on public.order_reviews
for each row execute function public.notify_admin_new_review();
