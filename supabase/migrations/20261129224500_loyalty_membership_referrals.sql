alter table public.system_settings add column referral_bonus_points integer not null default 50
  check (referral_bonus_points between 0 and 1000000);

alter table public.customer_points_ledger
  drop constraint customer_points_ledger_reason_type_check,
  add constraint customer_points_ledger_reason_type_check check (
    reason_type in ('ORDER_PURCHASE','ORDER_REVIEW','COUPON_REDEEMED','ORDER_CANCELLED','ADMIN_ADJUSTMENT','REFERRAL_COMPLETED')
  ),
  add column referral_friend_phone text;
create unique index loyalty_referral_friend_once_idx on public.customer_points_ledger(referral_friend_phone)
  where reason_type='REFERRAL_COMPLETED' and referral_friend_phone is not null;
create index if not exists referral_rewards_referrer_idx on public.referral_rewards(referrer_order_id);

create function public.loyalty_membership_orders(p_phone text) returns integer
language sql stable set search_path=public as $$
  select count(*)::integer from public.orders
  where loyalty_phone=p_phone and payment_status in ('paid','completed')
    and (status::text in ('active','delivered','follow_up_complete','expired','suspended','suspended_security')
      or salla_order_id like 'manual:%' and status::text<>'cancelled')
$$;

create function public.loyalty_membership_bonus(p_orders integer) returns integer
language sql immutable set search_path=public as $$
  select case when p_orders>=6 then 25 when p_orders>=3 then 15 else 0 end
$$;

create function public.loyalty_can_invite(p_phone text) returns boolean
language sql stable set search_path=public as $$
  select exists(select 1 from public.orders where loyalty_phone=p_phone
    and payment_status in ('paid','completed') and status::text in ('active','delivered','follow_up_complete')
    and expires_at>now())
$$;

create function public.loyalty_record_referral() returns trigger
language plpgsql security definer set search_path=public as $$
declare
  v_referrer public.orders%rowtype;
  v_referred public.orders%rowtype;
  v_points integer;
  v_name text;
begin
  select * into v_referrer from public.orders where id=new.referrer_order_id;
  select * into v_referred from public.orders where id=new.referred_order_id;
  if v_referrer.loyalty_phone is null or v_referred.loyalty_phone is null
    or v_referrer.loyalty_phone=v_referred.loyalty_phone
    or v_referrer.payment_status not in ('paid','completed')
    or v_referred.payment_status not in ('paid','completed')
    or v_referrer.status::text='cancelled' or v_referred.status::text='cancelled' then return new; end if;
  perform public.loyalty_lock(v_referrer.loyalty_phone);
  select referral_bonus_points into v_points from public.system_settings where singleton;
  select name into v_name from public.customers where id=v_referrer.customer_id;
  if v_points>0 then
    insert into public.customer_points_ledger
      (customer_phone,customer_name,order_id,order_number,points_delta,reason_type,reason_ar,referral_friend_phone)
    values (v_referrer.loyalty_phone,v_name,v_referred.id,null,v_points,'REFERRAL_COMPLETED','مكافأة دعوة صديق',v_referred.loyalty_phone)
    on conflict do nothing;
  end if;
  return new;
end $$;
create trigger referral_loyalty_ledger after insert on public.referral_rewards
  for each row execute function public.loyalty_record_referral();

create function public.loyalty_hub_details(p_phone text) returns jsonb
language sql stable security definer set search_path=public as $$
  with membership as (select public.loyalty_membership_orders(p_phone) as completed),
  referral as (
    select (select o.referral_code from public.orders o where o.loyalty_phone=p_phone
      and o.payment_status in ('paid','completed') and o.status::text<>'cancelled'
      and public.loyalty_can_invite(p_phone) and o.referral_code is not null
      order by o.created_at,o.id limit 1) as code,
      (select count(distinct friend.loyalty_phone)::integer from public.referral_rewards r
        join public.orders sponsor on sponsor.id=r.referrer_order_id
        join public.orders friend on friend.id=r.referred_order_id
        where sponsor.loyalty_phone=p_phone and friend.loyalty_phone<>p_phone
          and friend.payment_status in ('paid','completed') and friend.status::text<>'cancelled') as completed,
      greatest(coalesce(s.referral_coupon_target,5),1) as goal, s.referral_bonus_points as bonus_points
    from public.system_settings s where s.singleton
  )
  select public.loyalty_hub(p_phone) || jsonb_build_object(
    'membership',jsonb_build_object('completed',m.completed,'bonus_percent',public.loyalty_membership_bonus(m.completed)),
    'referral',to_jsonb(r))
  from membership m cross join referral r
$$;

revoke all on function public.loyalty_membership_orders(text),public.loyalty_membership_bonus(integer),
  public.loyalty_can_invite(text),public.loyalty_record_referral(),public.loyalty_hub_details(text) from public,anon,authenticated;
grant execute on function public.loyalty_hub_details(text) to service_role;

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
  v_bonus := public.loyalty_membership_bonus(public.loyalty_membership_orders(new.loyalty_phone));
  insert into public.customer_points_ledger
    (customer_phone,customer_name,order_id,order_number,product_id,points_delta,reason_type,reason_ar)
  select new.loyalty_phone, v_name, new.id, new.order_number, item.product_id, round(item.points::numeric * (100+v_bonus)/100)::integer,
    'ORDER_PURCHASE', 'شراء ' || coalesce(item.title,new.product_name,'منتج رقمي') ||
      case when v_bonus>0 then ' · مكافأة العضوية +' || v_bonus || '%' else '' end
  from jsonb_to_recordset(new.loyalty_items) as item(product_id text,title text,points integer)
  where item.points > 0 on conflict do nothing;
  return new;
end $$;

create or replace function public.reward_order_referral_secure(p_referral_code text, p_referred_order_id uuid, p_claim_ip_hash text default null)
returns table(rewarded boolean, referrer_order_id uuid, new_expires_at timestamptz, referral_count integer, milestone_due integer)
language plpgsql security definer set search_path = public as $$
declare
  v_referrer public.orders%rowtype;
  v_referred public.orders%rowtype;
  v_count integer;
  v_target integer;
  v_milestone integer;
  v_self boolean;
begin
  select * into v_referred from public.orders where id = p_referred_order_id for update;
  select * into v_referrer from public.orders where referral_code = upper(trim(p_referral_code)) for update;
  if v_referred.id is null or v_referrer.id is null or v_referrer.id = v_referred.id
     or v_referred.referred_by_order_id is not null
     or (v_referrer.loyalty_phone is not null and not public.loyalty_can_invite(v_referrer.loyalty_phone))
     or (v_referrer.loyalty_phone is null and v_referrer.expires_at <= now())
     or v_referred.payment_status not in ('paid','completed') or v_referrer.payment_status not in ('paid','completed')
     or v_referred.status::text='cancelled' or v_referrer.status::text='cancelled' then
    return query select false, null::uuid, null::timestamptz, 0, null::integer; return;
  end if;
  v_self := (v_referrer.loyalty_phone is not null and v_referrer.loyalty_phone=v_referred.loyalty_phone) or
    (nullif(regexp_replace(coalesce(v_referrer.customer_phone,''),'[^0-9]','','g'),'') is not null and regexp_replace(coalesce(v_referrer.customer_phone,''),'[^0-9]','','g') = regexp_replace(coalesce(v_referred.customer_phone,''),'[^0-9]','','g'))
    or (nullif(lower(trim(coalesce(v_referrer.customer_email,''))),'') is not null and lower(trim(v_referrer.customer_email)) = lower(trim(v_referred.customer_email)))
    or (v_referrer.locked_device_fingerprint_hash is not null and v_referrer.locked_device_fingerprint_hash = v_referred.locked_device_fingerprint_hash)
    or (v_referrer.last_lookup_ip_hash is not null and v_referrer.last_lookup_ip_hash = coalesce(p_claim_ip_hash, v_referred.last_lookup_ip_hash));
  if v_self then
    insert into public.audit_logs(actor_type, action, entity_type, entity_id, metadata)
    values ('system','self_referral_blocked','order',v_referred.id,jsonb_build_object('referrer_order_id',v_referrer.id));
    return query select false, v_referrer.id, v_referrer.expires_at, 0, null::integer; return;
  end if;
  insert into public.referral_rewards(referrer_order_id, referred_order_id)
  values(v_referrer.id, v_referred.id) on conflict(referred_order_id) do nothing;
  if not found then return query select false, v_referrer.id, v_referrer.expires_at, 0, null::integer; return; end if;
  update public.orders set referred_by_order_id=v_referrer.id, referral_rewarded_at=now(), last_lookup_ip_hash=coalesce(p_claim_ip_hash,last_lookup_ip_hash), updated_at=now() where id=v_referred.id;
  select count(*)::integer into v_count from public.referral_rewards r where r.referrer_order_id=v_referrer.id;
  select greatest(coalesce(referral_coupon_target,5),1) into v_target from public.system_settings where singleton=true;
  v_target := coalesce(v_target,5);
  v_milestone := case when mod(v_count,v_target)=0 then v_count/v_target else null end;
  return query select true, v_referrer.id, v_referrer.expires_at, v_count, v_milestone;
end $$;


create function public.loyalty_claim_referral(p_phone text,p_code text,p_ip_hash text)
returns jsonb language plpgsql security definer set search_path=public as $$
declare
  v_friend uuid;
  v_sponsor uuid;
  v_result record;
begin
  select id into v_friend from public.orders where loyalty_phone=p_phone and payment_status in ('paid','completed')
    and status::text<>'cancelled' order by created_at,id limit 1;
  if v_friend is null then return '{"pending":true}'; end if;

  select id into v_sponsor from public.orders where referral_code=p_code;
  if v_sponsor is null or v_sponsor=v_friend then return '{"rewarded":false}'; end if;
  perform id from public.orders where id in (v_friend,v_sponsor) order by id for update;
  if exists(select 1 from public.referral_rewards r join public.orders o on o.id=r.referred_order_id
    where o.loyalty_phone=p_phone) then return '{"rewarded":false}'; end if;

  select * into v_result from public.reward_order_referral_secure(p_code,v_friend,p_ip_hash);
  return jsonb_build_object('rewarded',v_result.rewarded,'referrer_order_id',v_result.referrer_order_id,'milestone_due',v_result.milestone_due);
end $$;
revoke all on function public.loyalty_claim_referral(text,text,text) from public,anon,authenticated;
grant execute on function public.loyalty_claim_referral(text,text,text) to service_role;

create or replace function public.auto_replace_order_account(p_request_id uuid)
returns table(approved boolean, replacement_email_account_id uuid, reason text)
language plpgsql security definer set search_path = public as $$
declare
  v_request public.compensation_requests%rowtype;
  v_order public.orders%rowtype;
  v_old_account uuid;
  v_new_account uuid;
  v_previous_auto integer;
begin
  select * into v_request from public.compensation_requests where id = p_request_id for update;
  if not found then return query select false, null::uuid, 'request_not_found'::text; return; end if;
  select * into v_order from public.orders where id = v_request.order_id for update;
  if v_order.status::text in ('cancelled','suspended','expired') or v_order.payment_status <> 'paid'
    or (v_order.expires_at is not null and v_order.expires_at <= now()) then
    return query select false, null::uuid, 'order_inactive'::text;
    return;
  end if;
  select aa.email_account_id into v_old_account from public.account_assignments aa where aa.order_id = v_order.id for update;
  select count(*) into v_previous_auto from public.compensation_requests cr
    where cr.order_id = v_order.id and cr.review_mode = 'auto_approved' and cr.status = 'approved' and cr.id <> p_request_id;
  if v_request.review_mode <> 'auto_approved' or v_order.security_strikes > 0 or v_request.cumulative_strikes > 0 or v_previous_auto >= 2 then
    update public.compensation_requests set review_mode = 'manual_review', status = 'submitted' where id = p_request_id;
    return query select false, null::uuid, 'manual_review_required'::text; return;
  end if;
  -- Serialize same-service allocations and give pending eligible platinum requests first access.
  perform pg_advisory_xact_lock(hashtextextended('loyalty-compensation:' || v_order.store_id || ':' || v_order.service_type::text,0));
  if public.loyalty_membership_orders(v_order.loyalty_phone)<6 and exists (
    select 1 from public.compensation_requests candidate join public.orders o on o.id=candidate.order_id
    where candidate.id<>p_request_id and candidate.status='submitted' and candidate.review_mode='auto_approved'
      and candidate.created_at>now()-interval '30 seconds' and candidate.cumulative_strikes=0
      and o.store_id=v_order.store_id and o.service_type=v_order.service_type
      and o.status::text not in ('cancelled','expired','suspended','suspended_security')
      and o.payment_status='paid' and o.expires_at>now() and o.security_strikes=0
      and public.loyalty_membership_orders(o.loyalty_phone)>=6
      and (select count(*) from public.compensation_requests prior where prior.order_id=o.id and prior.status='approved' and prior.review_mode='auto_approved')<2
  ) then
    update public.compensation_requests set review_mode='manual_review' where id=p_request_id;
    return query select false,null::uuid,'platinum_priority'::text;
    return;
  end if;
  select ea.id into v_new_account
  from public.email_accounts ea
  where ea.store_id = v_order.store_id
    and ea.service_type = v_order.service_type
    and ea.is_active and ea.archived_at is null
    and coalesce(ea.integrity_status, 'healthy') = 'healthy'
    and ea.id is distinct from v_old_account
    and (select count(*) from public.account_assignments aa where aa.email_account_id = ea.id and aa.released_at is null) < ea.max_slots
  order by ea.created_at asc for update of ea skip locked limit 1;
  if v_new_account is null then
    update public.compensation_requests set review_mode = 'manual_review', status = 'submitted' where id = p_request_id;
    return query select false, null::uuid, 'no_healthy_capacity'::text; return;
  end if;
  update public.email_accounts set integrity_status = 'review_required', integrity_alerted_at = now() where id = v_old_account;
  update public.account_assignments set email_account_id = v_new_account, assigned_at = now(), released_at = null where order_id = v_order.id;
  update public.compensation_requests set status = 'approved', old_email_account_id = v_old_account,
    replacement_email_account_id = v_new_account, reviewed_at = now() where id = p_request_id;
  insert into public.audit_logs(actor_type, action, entity_type, entity_id, metadata)
  values ('system', 'automatic_compensation', 'order', v_order.id,
    jsonb_build_object('request_id', p_request_id, 'old_account', v_old_account, 'replacement_account', v_new_account));
  return query select true, v_new_account, 'approved'::text;
end $$;
