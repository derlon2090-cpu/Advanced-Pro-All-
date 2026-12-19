-- The seven-character order program is separate from the legacy loyalty hub.
alter table public.orders
  add column first_vault_unlock_at timestamptz,
  add column verified_review_at timestamptz,
  add column ref_code text unique check (ref_code ~ '^[A-HJ-NP-Z2-9]{7}$'),
  add column ref_device text, add column ref_ip text,
  add column recovery_used_at timestamptz;

alter table public.order_reviews add column is_public boolean not null default false,
  add column quick_tags text[] not null default '{}';

create function public.capture_first_unlock() returns trigger language plpgsql set search_path=public as $$
begin
  update orders set first_vault_unlock_at=new.created_at where id=new.entity_id and first_vault_unlock_at is null;
  return new;
end $$;
create trigger record_first_unlock after insert on public.audit_logs for each row
when (new.entity_type='order' and new.actor_type in ('customer','system') and new.action in ('crunchyroll_vault_consent','customer_credential_reveal'))
execute function public.capture_first_unlock();
update public.orders o set first_vault_unlock_at=a.ts from
 (select entity_id,min(created_at) ts from public.audit_logs where entity_type='order' and actor_type in ('customer','system')
  and action in ('crunchyroll_vault_consent','customer_credential_reveal') group by entity_id) a where o.id=a.entity_id;

create function public.submit_verified_review(p_order uuid,p_binding text,p_rating int,p_comment text,p_tags text[],p_public boolean)
returns text language plpgsql set search_path=public as $$
declare o orders;
begin
  if p_rating not between 1 and 5 or length(p_comment)>240 or p_comment ~ '[<>]' then return 'invalid'; end if;
  update orders set verified_review_at=now() where id=p_order and verified_review_at is null
    and first_vault_unlock_at<=now()-interval '24 hours' and device_bind_token_hash=p_binding
    and payment_status in ('paid','completed') and status::text not in ('suspended','suspended_security','failed','cancelled')
    and (expires_at is null or expires_at>now()) returning * into o;
  if not found then
    if exists(select from order_reviews where order_id=p_order) then return 'duplicate'; end if;
    return 'locked';
  end if;
  insert into order_reviews(order_id,order_number,product_name,customer_name,rating,comment,quick_tags,is_public)
  values(o.id,o.order_number,coalesce(o.product_name,'منتج رقمي'),(select name from customers where id=o.customer_id),
    p_rating,p_comment,p_tags,p_public and p_rating>=4)
  on conflict(order_id) do nothing;
  return case when found then 'saved' else 'duplicate' end;
end $$;

create table public.referral_events(
 id bigint generated always as identity primary key, created_at timestamptz not null default now(),
 referrer_order_id uuid references public.orders on delete set null,
 referred_order_id uuid references public.orders on delete set null, status_reason text not null
);
create index referral_events_order on public.referral_events(referred_order_id,created_at desc);
create table public.order_invites(
 referred_order_id uuid primary key references public.orders on delete cascade,
 referrer_order_id uuid not null references public.orders on delete cascade,
 referred_customer_hash text not null unique, email_hash text unique, device_hash text not null unique,
 clicked_at timestamptz, qualified boolean not null default false,
 check(referrer_order_id<>referred_order_id)
);
create index order_invite_owner on public.order_invites(referrer_order_id);
create table public.unused_coupons(
 code text primary key check(length(trim(code))>0), expires_at timestamptz,
 assigned_to uuid unique references public.orders on delete restrict
);
create table public.order_invite_rewards(
 referrer_order_id uuid primary key references public.orders on delete restrict,
 customer_phone_hash text not null, created_at timestamptz not null default now(),
 reward_status text not null check(reward_status in ('pending_fulfillment','issued')),
 coupon text unique references public.unused_coupons(code)
);
create index invite_month on public.order_invite_rewards(customer_phone_hash,created_at);
alter table public.referral_events enable row level security;
alter table public.order_invites enable row level security;
alter table public.unused_coupons enable row level security;
alter table public.order_invite_rewards enable row level security;
revoke all on public.referral_events,public.order_invites,public.unused_coupons,public.order_invite_rewards from public,anon,authenticated;
grant select,insert,update,delete on public.referral_events,public.order_invites,public.unused_coupons,public.order_invite_rewards to service_role;

create function public.invite_progress(p_owner uuid) returns jsonb language plpgsql set search_path=public as $$
declare n int; waiting int; h text; ticket text; reward order_invite_rewards; month_start timestamptz;
begin
  select encode(sha256(convert_to(loyalty_phone,'UTF8')),'hex') into h from orders where id=p_owner;
  if h is null then return null; end if;
  perform pg_advisory_xact_lock(hashtextextended('invite:'||h,0));
  select * into reward from order_invite_rewards where referrer_order_id=p_owner;
  if reward.coupon is not null then return jsonb_build_object('count',5,'coupon',reward.coupon,'rewardStatus','issued'); end if;
  select count(*) filter(where qualified),count(*) filter(where not qualified) into n,waiting
    from order_invites i join orders o on o.id=i.referred_order_id where referrer_order_id=p_owner
    and o.payment_status not in ('cancelled','canceled','refunded');
  month_start:=date_trunc('month',now() at time zone 'Asia/Riyadh') at time zone 'Asia/Riyadh';
  if n>=5 and (reward.referrer_order_id is not null or
    (select count(*) from order_invite_rewards where customer_phone_hash=h and created_at>=month_start)<2) then
    insert into order_invite_rewards(referrer_order_id,customer_phone_hash,reward_status)
      values(p_owner,h,'pending_fulfillment') on conflict do nothing;
    select code into ticket from unused_coupons where assigned_to is null and (expires_at is null or expires_at>now())
      order by expires_at nulls last,code limit 1 for update skip locked;
    if ticket is not null then
      update unused_coupons set assigned_to=p_owner where code=ticket;
      update order_invite_rewards set reward_status='issued',coupon=ticket where referrer_order_id=p_owner;
    end if;
  elsif n<5 then
    delete from order_invite_rewards where referrer_order_id=p_owner and coupon is null;
  end if;
  return jsonb_build_object('count',least(n,5),'pending',least(waiting,greatest(0,5-n)),
    'coupon',ticket,'rewardStatus',(select reward_status from order_invite_rewards where referrer_order_id=p_owner));
end $$;

create function public.cancel_order_invite() returns trigger language plpgsql set search_path=public as $$
declare owner_id uuid;
begin
  delete from order_invites where referred_order_id=new.id returning referrer_order_id into owner_id;
  if found then
    insert into referral_events(referrer_order_id,referred_order_id,status_reason) values(owner_id,new.id,'cancelled');
    perform invite_progress(owner_id);
  end if;
  return new;
end $$;
create trigger revoke_order_invite after update of payment_status,salla_status on public.orders for each row
when (new.payment_status in ('cancelled','canceled','refunded') or new.salla_status in ('cancelled','canceled','refunded'))
execute function public.cancel_order_invite();

create function public.order_engagement(p_order uuid,p_binding text,p_device text,p_ip text,p_code text,
 p_click timestamptz,p_manual boolean,p_salla jsonb,p_min numeric) returns jsonb language plpgsql set search_path=public,extensions as $$
declare o orders; sponsor orders; prior order_invites; reason text; fresh boolean; recovery boolean:=false;
  stamp timestamptz:=(p_salla->>'created')::timestamptz; enabled boolean; code text; bytes bytea;
begin
  select * into o from orders where id=p_order and device_bind_token_hash=p_binding for update;
  if not found then return null; end if;
  enabled:=coalesce((select referral_coupon_enabled from system_settings where singleton),true)
    and o.loyalty_phone is not null and o.salla_order_id ~ '^[0-9]+$'
    and o.payment_status not in ('cancelled','canceled','refunded');
  if enabled and o.payment_status in ('paid','completed') and p_device is not null and p_ip is not null then
    if o.ref_code is null then
      loop
        bytes:=gen_random_bytes(7);
        select string_agg(substr('ABCDEFGHJKLMNPQRSTUVWXYZ23456789',1+(get_byte(bytes,k)%32),1),'' order by k) into code from generate_series(0,6) k;
        begin
          update orders set ref_code=code,ref_device=p_device,ref_ip=p_ip where id=o.id;
          o.ref_code:=code; exit;
        exception when unique_violation then null;
        end;
      end loop;
    end if;
  end if;
  select * into prior from order_invites where referred_order_id=o.id;
  if enabled and (p_salla is not null or p_code is not null or prior.referred_order_id is not null) then
    fresh:=coalesce((p_salla->>'orders')::int,1)<=1 and not exists(
      select from orders x where x.id<>o.id and x.created_at<=o.created_at and
      (x.loyalty_phone=o.loyalty_phone or (x.customer_id=o.customer_id and exists(select from customers where id=o.customer_id and salla_customer_id ~ '^[1-9][0-9]*$')) or lower(nullif(x.customer_email,''))=lower(o.customer_email)));
    recovery:=prior.referred_order_id is null and o.recovery_used_at is null and fresh and p_code is null
      and stamp>now()-interval '24 hours' and stamp<=now();
    if p_code is not null or (prior.referred_order_id is not null and not prior.qualified) then
      if prior.referred_order_id is not null then
        select * into sponsor from orders where id=prior.referrer_order_id;
        p_click:=prior.clicked_at;
      else
        select * into sponsor from orders where ref_code=p_code;
      end if;
      if (p_manual or p_code is not null) and o.recovery_used_at is null and p_salla is not null then
        update orders set recovery_used_at=now() where id=o.id;
      end if;
      reason:=case
        when p_manual and (o.recovery_used_at is not null or prior.referred_order_id is not null) then 'duplicate_claim'
        when prior.qualified then 'duplicate_order'
        when sponsor.id is null or sponsor.payment_status not in ('paid','completed') or sponsor.store_id<>o.store_id then 'invalid_code'
        when sponsor.id=o.id or sponsor.loyalty_phone=o.loyalty_phone or lower(nullif(o.customer_email,''))=lower(sponsor.customer_email)
          or (sponsor.customer_id=o.customer_id and exists(select from customers where id=o.customer_id and salla_customer_id ~ '^[1-9][0-9]*$')) or sponsor.ref_ip=p_ip then 'self_referral'
        when p_device is null or p_ip is null then 'missing_identity'
        when sponsor.ref_device=p_device or sponsor.locked_device_fingerprint_hash=o.locked_device_fingerprint_hash then 'duplicate_device'
        when stamp is null or p_salla->>'id' is distinct from o.salla_order_id then 'salla_unavailable'
        when stamp>now() or (p_click is not null and stamp<=p_click) then 'order_before_click'
        when prior.referred_order_id is null and ((p_manual and stamp<=now()-interval '24 hours') or
          (not p_manual and (p_click is null or p_click<now()-interval '7 days'))) then 'expired'
        when not fresh then 'existing_customer'
        when exists(select from order_invites where device_hash=p_device and referred_order_id<>o.id) then 'duplicate_device'
        when coalesce((p_salla->>'amount')::numeric,0)<greatest(1,p_min) then 'below_min_amount'
        when p_salla->>'revoked'='true' or o.salla_status in ('refunded','cancelled','canceled') then 'cancelled'
        when o.payment_status not in ('paid','completed') or p_salla->>'paid' is distinct from 'true'
          or p_salla->>'fulfilled' is distinct from 'true' then 'awaiting_payment'
        when o.first_vault_unlock_at is null then 'awaiting_vault_unlock'
        else 'qualified' end;
      if reason in ('qualified','awaiting_payment','awaiting_vault_unlock') then
        begin
          insert into order_invites values(o.id,sponsor.id,encode(sha256(convert_to(o.loyalty_phone,'UTF8')),'hex'),
            encode(sha256(convert_to(lower(nullif(o.customer_email,'')),'UTF8')),'hex'),p_device,p_click,reason='qualified')
            on conflict(referred_order_id) do update set qualified=excluded.qualified;
          if reason='qualified' then perform invite_progress(sponsor.id); end if;
        exception when unique_violation then reason:='duplicate_customer'; end;
      elsif reason in ('existing_customer','cancelled','below_min_amount','invalid_code') then
        delete from order_invites where referred_order_id=o.id and not qualified;
      end if;
      insert into referral_events(referrer_order_id,referred_order_id,status_reason) values(sponsor.id,o.id,reason);
    end if;
  elsif p_code is not null then
    reason:='ineligible_order';
    insert into referral_events(referred_order_id,status_reason) values(o.id,reason);
  end if;
  return jsonb_build_object('firstUnlock',o.first_vault_unlock_at,'serverNow',now(),'reason',reason,
    'recovery',coalesce(recovery,false),'pendingClaim',prior.qualified=false,
    'program',case when enabled and o.ref_code is not null then invite_progress(o.id)||jsonb_build_object('code',o.ref_code) end);
end $$;
revoke all on function public.order_engagement(uuid,text,text,text,text,timestamptz,boolean,jsonb,numeric),
 public.submit_verified_review(uuid,text,int,text,text[],boolean),public.invite_progress(uuid),
 public.capture_first_unlock(),public.cancel_order_invite() from public,anon,authenticated;
grant execute on function public.order_engagement(uuid,text,text,text,text,timestamptz,boolean,jsonb,numeric),
 public.submit_verified_review(uuid,text,int,text,text[],boolean),public.invite_progress(uuid) to service_role;

-- The customer hub must satisfy the same device, timing and uniqueness checks.
create function public.loyalty_verified_review(p_phone text,p_order uuid,p_binding text,p_rating int,p_comment text,p_tags text[],p_public boolean)
returns text language plpgsql set search_path=public as $$
begin
  if not exists(select from orders where id=p_order and loyalty_phone=p_phone and payment_status in ('paid','completed')
    and status::text in ('active','delivered','follow_up_complete')) then return 'locked'; end if;
  return submit_verified_review(p_order,p_binding,p_rating,p_comment,p_tags,p_public);
end $$;
revoke all on function public.loyalty_verified_review(text,uuid,text,int,text,text[],boolean) from public,anon,authenticated;
grant execute on function public.loyalty_verified_review(text,uuid,text,int,text,text[],boolean) to service_role;
notify pgrst,'reload schema';
