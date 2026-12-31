begin;

-- The API supplies the authenticated session and observed platform. The
-- customer can only confirm a fixed correction on the existing binding.
create or replace function public.customer_correct_android_platform(
  p_order uuid,p_account uuid,p_binding text,p_proof text,p_country text,p_observed text,p_apply boolean
) returns text language plpgsql security definer set search_path=public,pg_temp as $$
declare
  a email_accounts%rowtype; o orders%rowtype; s otp_sessions%rowtype; assigned timestamptz;
  stamp timestamptz; blocked_android boolean;
begin
  if p_order is null or p_account is null or p_apply is null or nullif(p_binding,'') is null
    or coalesce(p_proof,'') !~ '^[a-f0-9]{64}$' or coalesce(p_observed,'') not in ('android','linux')
    then return 'unavailable'; end if;
  -- Lock in the same order as delivery. Never race a newly approved OTP.
  select * into a from email_accounts where id=p_account for update;
  select * into o from orders where id=p_order for update;
  select assigned_at into assigned from account_assignments where order_id=p_order and email_account_id=p_account
    and released_at is null and status not in ('expired','revoked')
    and coalesce(customer_expires_at,o.expires_at)>clock_timestamp() for update;
  select * into s from otp_sessions where account_id=p_account and order_id=p_order for update;
  stamp:=clock_timestamp();
  if (a.service_type='crunchyroll' and a.is_active and a.archived_at is null
    and coalesce(a.integrity_status,'healthy')='healthy' and a.operational_status is distinct from 'quarantined'
    and o.service_type='crunchyroll' and o.payment_status='paid' and o.status='delivered'
    and o.expires_at>stamp and (o.cooldown_until is null or o.cooldown_until<=stamp)
    and (select count(*) from account_assignments where order_id=p_order and released_at is null)=1
    and o.device_locked_at>=assigned and o.device_bind_token_hash=p_binding and o.registered_country_code=p_country
    and o.device_permanently_locked and not o.crunchyroll_device_permanently_locked
    and o.bound_stream_device_type='linux' and o.declared_device_category='linux' and o.locked_os_name='Linux'
    and o.proof_verdict='UNVERIFIED' and not o.vault_frozen and o.browser_strikes=0
    and o.otp_used=0 and not o.primary_login_used and o.otp_confirmed_at is null
    and o.verified_device_fingerprint is null and o.bound_stream_device_fingerprint is null
    and o.verified_device_os_family is null and o.verified_crunchyroll_client is null
    and not exists(select 1 from audit_logs where entity_type='order' and entity_id=p_order and
      action in ('viewing_platform_corrected','approved','allowed_with_note','login_confirmed','code_confirmed_and_logged'))
    and not exists(select 1 from device_access_events where order_id=p_order
      and (otp_delivered_at is not null or otp_received_at is not null))
    and not exists(select 1 from otp_sessions where order_id=p_order and
      (code_received_at is not null or sealed is not null or revealed_at is not null
        or status in ('approved','allowed_with_note','revealed','login_confirmed')
        or (status='waiting' and expires_at>stamp)))
    and exists(select 1 from device_access_events where order_id=p_order and account_id=p_account
      and decision='declaration_locked' and declaration_locked_at=o.device_locked_at
      and physical_core_hash=o.locked_device_fingerprint_hash and session_proof_hash=p_proof)
    and exists(select 1 from device_access_events where order_id=p_order and account_id=p_account
      and decision='vault_opened' and vault_opened_at between greatest(assigned,stamp-interval '10 minutes') and stamp
      and physical_core_hash=o.locked_device_fingerprint_hash and session_proof_hash=p_proof and country_code=p_country)
  ) is not true then return 'unavailable'; end if;
  -- If desktop mode still reports Linux, require an Android mismatch from
  -- this precise device's rejected intent. Never search unassigned mailbox messages.
  blocked_android:=s.status='blocked_device_mismatch' and s.binding=p_binding and s.started_at>=o.device_locked_at
    and s.device ~* '^android( [0-9.]+)?$'
    and exists(select 1 from device_access_events where order_id=p_order and account_id=p_account
      and decision='session_intent' and session_intent_at=s.started_at and session_proof_hash=p_proof
      and physical_core_hash=o.locked_device_fingerprint_hash and country_code=p_country);
  if p_observed='linux' and blocked_android is not true then return 'check_android'; end if;
  if not p_apply then return 'available'; end if;
  insert into audit_logs(actor_type,action,entity_type,entity_id,metadata)
    values('customer','viewing_platform_corrected','order',p_order,jsonb_build_object(
      'from','linux','to','android','binding_changed',false,'transaction',txid_current()::text,
      'reason','تصحيح ذاتي قبل أول كود','source',case when p_observed='android' then 'platform' else 'bound_mismatch' end));
  update orders set bound_stream_device_type='android',bound_stream_device_name='Android',
    declared_device_category='android',declared_device_normalized='Android' where id=p_order;
  return 'corrected';
end $$;
revoke all on function public.customer_correct_android_platform(uuid,uuid,text,text,text,text,boolean)
  from public,anon,authenticated;
grant execute on function public.customer_correct_android_platform(uuid,uuid,text,text,text,text,boolean) to service_role;

create or replace function public.enforce_permanent_stream_device()
returns trigger language plpgsql set search_path=public,pg_temp as $$
declare correction boolean:=false;
begin
  if tg_op='INSERT' then
    if new.bound_stream_device_type is not null then new.device_permanently_locked:=true; end if;
    return new;
  end if;
  if old.device_permanently_locked or old.bound_stream_device_type is not null then
    if old.bound_stream_device_type='linux' and new.bound_stream_device_type='android'
      and old.bound_stream_device_fingerprint is null and new.bound_stream_device_fingerprint is null
      and old.otp_used=0 and not old.primary_login_used and old.device_locked_at=new.device_locked_at
      and old.device_bind_token_hash=new.device_bind_token_hash
      and old.locked_device_fingerprint_hash=new.locked_device_fingerprint_hash
      and new.declared_device_category='android' and new.bound_stream_device_name='Android'
      and current_user=pg_get_userbyid((select proowner from pg_proc
        where oid='public.correct_android_viewing_platform(uuid,text,text)'::regprocedure)) then
      select exists(select 1 from public.audit_logs where entity_id=old.id and entity_type='order'
        and action='viewing_platform_corrected' and actor_type in ('admin','customer')
        and metadata->>'from'='linux' and metadata->>'to'='android'
        and metadata->>'transaction'=txid_current()::text) into correction;
    end if;
    if (new.bound_stream_device_type is distinct from old.bound_stream_device_type and not correction)
      or new.bound_stream_at is distinct from old.bound_stream_at
      or (old.bound_stream_device_fingerprint is not null and
        (new.bound_stream_device_fingerprint is distinct from old.bound_stream_device_fingerprint
          or new.bound_stream_device_name is distinct from old.bound_stream_device_name)) then
      raise exception 'STREAM_DEVICE_PERMANENTLY_LOCKED' using errcode='23514';
    end if;
    new.device_permanently_locked:=true;
  elsif new.bound_stream_device_type is not null then
    new.device_permanently_locked:=true;
  end if;
  return new;
end $$;
commit;
