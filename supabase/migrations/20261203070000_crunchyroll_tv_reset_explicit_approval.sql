begin;

-- Reset prepares exactly one new approval opportunity. The ten-minute window
-- starts only after the customer confirms the viewing device and approval.
create or replace function public.crunchyroll_tv_self_reset(
  p_order_id uuid, p_account_id uuid, p_token text, p_binding_hash text,
  p_last4 text, p_consent_text text
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_order public.orders%rowtype;
  v_account public.email_accounts%rowtype;
  v_now timestamptz;
  v_phone jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended('crunchyroll-approval:' || p_order_id::text, 0));
  select * into v_account from public.email_accounts
    where id=p_account_id and is_active and archived_at is null for update;
  if not found then return jsonb_build_object('code','SEAT_UNAVAILABLE'); end if;
  select * into v_order from public.orders
    where id=p_order_id and tracking_token=p_token for update;
  v_now := clock_timestamp();
  if not found or v_order.device_bind_token_hash is null
    or v_order.device_bind_token_hash is distinct from p_binding_hash
    or v_order.service_type::text is distinct from 'crunchyroll'
    or v_order.payment_status is distinct from 'paid'
    or v_order.acknowledged_at is null
    or v_order.status::text not in ('active','delivered','no_security_action','security_action_required','awaiting_customer','follow_up_complete')
    or (v_order.expires_at is not null and v_order.expires_at<=v_now)
    or v_order.cooldown_until>v_now
    or not exists (select 1 from public.account_assignments
      where order_id=p_order_id and email_account_id=p_account_id and released_at is null)
  then return jsonb_build_object('code','SEAT_UNAVAILABLE'); end if;
  if v_order.crunchyroll_tv_reset_count>=1
  then return jsonb_build_object('code','TV_RESET_USED'); end if;
  if v_order.bound_stream_device_type is distinct from 'tv'
    or v_order.bound_stream_device_fingerprint is null
  then return jsonb_build_object('code','TV_SCREEN_NOT_VERIFIED'); end if;
  if length(btrim(coalesce(p_consent_text,'')))<80
  then return jsonb_build_object('code','TV_RESET_CONSENT_REQUIRED'); end if;
  if v_account.account_mode is distinct from 'private' and exists (
    select 1 from public.service_reauth_sessions s
      join public.account_assignments a on a.order_id=s.order_id
    where s.email_account_id=p_account_id and s.order_id<>p_order_id
      and s.service_type='crunchyroll' and s.expires_at>v_now
      and s.closed_at is null and a.released_at is null
  ) then return jsonb_build_object('code','REAUTH_BUSY'); end if;

  v_phone := public.verify_order_phone_last4(p_order_id,p_last4);
  if v_phone->>'status'<>'verified' then
    return jsonb_build_object('code',case v_phone->>'status'
      when 'locked' then 'PHONE_LAST4_LOCKED'
      when 'unavailable' then 'PHONE_LAST4_UNAVAILABLE'
      else 'PHONE_LAST4_INVALID' end,
      'retryAfter',v_phone->'retry_after',
      'attemptsRemaining',v_phone->'attempts_remaining');
  end if;

  v_now := clock_timestamp();
  update public.service_reauth_sessions set closed_at=v_now
    where order_id=p_order_id and service_type='crunchyroll' and closed_at is null;
  update public.orders set
    bound_stream_device_fingerprint=null,
    bound_stream_last_seen_at=null,
    crunchyroll_tv_reset_expected_fingerprint=v_order.bound_stream_device_fingerprint,
    crunchyroll_tv_reset_count=1,
    crunchyroll_tv_reset_at=v_now,
    crunchyroll_approval_consumed_at=null,
    crunchyroll_approval_count=0,
    crunchyroll_approval_consent_text=null,
    crunchyroll_approval_device_hash=null,
    updated_at=v_now
    where id=p_order_id;
  insert into public.audit_logs
    (store_id,actor_type,action,entity_type,entity_id,metadata)
    values(v_order.store_id,'customer','tv_seat_self_reset','order',p_order_id,
      jsonb_build_object('order_number',v_order.order_number,
        'previous_category',v_order.bound_stream_device_type,
        'previous_name',v_order.bound_stream_device_name,
        'previous_fingerprint',v_order.bound_stream_device_fingerprint,
        'device_binding_hash',p_binding_hash,
        'consent_text',left(btrim(p_consent_text),800),
        'reset_at',v_now,'approval_ready',true,'reset_count',1));
  return jsonb_build_object('code','OK','resetCount',1,'approvalReady',true);
end $$;

revoke all on function public.crunchyroll_tv_self_reset(uuid,uuid,text,text,text,text)
  from public,anon,authenticated;
grant execute on function public.crunchyroll_tv_self_reset(uuid,uuid,text,text,text,text)
  to service_role;

-- The prepared reset may open its own approval session even if earlier
-- attempts reached the ordinary daily session cap. It still uses the normal
-- atomic approval consumer, consent audit and shared-account busy check.
create or replace function public.consume_crunchyroll_tv_reset_approval(
  p_order_id uuid, p_account_id uuid, p_token text, p_binding_hash text,
  p_consent_text text
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_order public.orders%rowtype;
  v_account public.email_accounts%rowtype;
  v_now timestamptz := clock_timestamp();
  v_session_id uuid;
  v_result jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended('crunchyroll-approval:' || p_order_id::text, 0));
  select * into v_account from public.email_accounts
    where id=p_account_id and is_active and archived_at is null for update;
  if not found then return jsonb_build_object('code','ORDER_PREPARING'); end if;
  select * into v_order from public.orders
    where id=p_order_id and tracking_token=p_token for update;
  if not found or v_order.device_bind_token_hash is null
    or v_order.device_bind_token_hash is distinct from p_binding_hash
    or v_order.service_type::text is distinct from 'crunchyroll'
    or v_order.payment_status is distinct from 'paid'
    or v_order.acknowledged_at is null
    or v_order.status::text not in ('active','delivered','no_security_action','security_action_required','awaiting_customer','follow_up_complete')
    or (v_order.expires_at is not null and v_order.expires_at<=v_now)
    or v_order.cooldown_until>v_now
    or not exists (select 1 from public.account_assignments
      where order_id=p_order_id and email_account_id=p_account_id and released_at is null)
  then return jsonb_build_object('code','SEAT_UNAVAILABLE'); end if;
  if v_order.crunchyroll_tv_reset_count<>1
    or v_order.crunchyroll_tv_reset_expected_fingerprint is null
    or v_order.bound_stream_device_type is distinct from 'tv'
  then return jsonb_build_object('code','TV_SCREEN_NOT_VERIFIED'); end if;
  if v_order.crunchyroll_approval_consumed_at is not null
    or v_order.crunchyroll_approval_count>=1
  then return jsonb_build_object('code','APPROVAL_ALREADY_CONSUMED'); end if;
  if v_account.account_mode is distinct from 'private' and exists (
    select 1 from public.service_reauth_sessions s
      join public.account_assignments a on a.order_id=s.order_id
    where s.email_account_id=p_account_id and s.order_id<>p_order_id
      and s.service_type='crunchyroll' and s.expires_at>v_now
      and s.closed_at is null and a.released_at is null
  ) then return jsonb_build_object('code','REAUTH_BUSY'); end if;

  insert into public.service_reauth_sessions
    (order_id,email_account_id,service_type,started_at,expires_at)
    values(p_order_id,p_account_id,'crunchyroll',v_now,v_now+interval '10 minutes')
    returning id into v_session_id;
  v_result := public.consume_crunchyroll_approval_once(
    p_order_id,p_account_id,p_token,p_binding_hash,p_consent_text,
    null,null,false);
  if v_result->>'code'<>'OK' then
    delete from public.service_reauth_sessions where id=v_session_id;
  end if;
  return v_result;
end $$;

revoke all on function public.consume_crunchyroll_tv_reset_approval(uuid,uuid,text,text,text)
  from public,anon,authenticated;
grant execute on function public.consume_crunchyroll_tv_reset_approval(uuid,uuid,text,text,text)
  to service_role;

commit;
