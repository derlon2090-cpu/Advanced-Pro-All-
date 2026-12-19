alter table public.order_invite_rewards
 drop constraint order_invite_rewards_reward_status_check,
 drop constraint order_invite_rewards_coupon_fkey,
 add check(reward_status in ('eligible','claiming','pending_fulfillment','issued','used')),
 add pending_coupon_code text unique, add proposed_at timestamptz, add claim_id uuid, add claimed_at timestamptz,
 add salla_coupon_id text unique, add coupon_issued_at timestamptz,
 add coupon_expires_at timestamptz, add used_at timestamptz;
alter table public.order_invite_rewards rename column coupon to coupon_code;
update public.order_invite_rewards set pending_coupon_code=coupon_code where coupon_code is not null;

create or replace function public.invite_progress(p_owner uuid) returns jsonb language plpgsql set search_path=public as $$
declare h text; n int; w int; r order_invite_rewards;
begin
 select encode(sha256(convert_to(loyalty_phone,'UTF8')),'hex') into h from orders where id=p_owner;
 if h is null then return null; end if;
 perform pg_advisory_xact_lock(hashtextextended('invite:'||h,0));
 select count(*) filter(where qualified),count(*) filter(where not qualified) into n,w
 from order_invites i join orders o on o.id=i.referred_order_id where referrer_order_id=p_owner
 and o.payment_status not in ('cancelled','canceled','refunded');
 if n>=5 and (select count(*) from order_invite_rewards where customer_phone_hash=h and
 created_at>=date_trunc('month',now() at time zone 'Asia/Riyadh') at time zone 'Asia/Riyadh')<2 then
  insert into order_invite_rewards(referrer_order_id,customer_phone_hash,reward_status)
  values(p_owner,h,'eligible') on conflict do nothing;
 elsif n<5 then
  delete from order_invite_rewards where referrer_order_id=p_owner and pending_coupon_code is null;
 end if;
 select * into r from order_invite_rewards where referrer_order_id=p_owner;
 if r.coupon_code is not null then n:=5; end if;
 return jsonb_build_object('count',least(n,5),'pending',least(w,greatest(0,5-n)),
 'rewardStatus',case when n>=5 then r.reward_status end,'coupon',r.coupon_code,
 'coupon_expires_at',r.coupon_expires_at,'serverNow',now());
end $$;

create function public.claim_invite(p_order uuid,p_binding text,p_action text,p_claim uuid,p_code text,p_external text)
returns jsonb language plpgsql set search_path=public as $$
declare r order_invite_rewards; progress jsonb; retry boolean;
begin
 perform 1 from orders where id=p_order and device_bind_token_hash=p_binding
 and payment_status in ('paid','completed') for update;
 if not found then return null; end if;
 progress:=invite_progress(p_order);
 select * into r from order_invite_rewards where referrer_order_id=p_order for update;
 if not found then return null; end if;
 if p_action='status' or r.coupon_code is not null then return progress; end if;
 if p_action='fail' and r.claim_id=p_claim then
  update order_invite_rewards set reward_status='pending_fulfillment',claim_id=null where referrer_order_id=p_order;
  return null;
 end if;
 if (progress->>'count')::int<5 then return null; end if;
 if p_action='reserve' then
  if r.reward_status='claiming' and r.claimed_at>now()-interval '60 seconds' then return progress; end if;
  if r.reward_status not in ('eligible','pending_fulfillment','claiming') then return null; end if;
  retry:=r.pending_coupon_code is not null;
  update order_invite_rewards set reward_status='claiming',claim_id=p_claim,claimed_at=now(),
   proposed_at=coalesce(proposed_at,now()),pending_coupon_code=coalesce(pending_coupon_code,p_code) where referrer_order_id=p_order returning * into r;
  return jsonb_build_object('reserved',r.pending_coupon_code,'retry',retry);
 end if;
 if r.claim_id is distinct from p_claim or r.reward_status<>'claiming' then return null; end if;
 if p_action='rotate' then
  update order_invite_rewards set pending_coupon_code=p_code,proposed_at=now() where referrer_order_id=p_order;
  return jsonb_build_object('reserved',p_code);
 elsif p_action='finish' and r.pending_coupon_code=p_code and p_external is not null then
  update order_invite_rewards set reward_status=case when used_at is null then 'issued' else 'used' end,
   coupon_code=p_code,salla_coupon_id=p_external,coupon_issued_at=r.proposed_at,coupon_expires_at=r.proposed_at+interval '72 hours',
   claim_id=null where referrer_order_id=p_order;
  return invite_progress(p_order)||jsonb_build_object('created',true);
 end if;
 return null;
end $$;
revoke all on function public.claim_invite(uuid,text,text,uuid,text,text) from public,anon,authenticated;
grant execute on function public.claim_invite(uuid,text,text,uuid,text,text) to service_role;
create function public.mark_invite_used() returns trigger language plpgsql set search_path=public as $$
begin
 if new.used_at is not null and new.coupon_code is not null then new.reward_status:='used'; end if;
 return new;
end $$;
create trigger mark_invite_used before update of used_at on public.order_invite_rewards
 for each row execute function public.mark_invite_used();
revoke all on function public.mark_invite_used() from public,anon,authenticated;
notify pgrst,'reload schema';
