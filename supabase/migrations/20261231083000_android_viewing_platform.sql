begin;

-- Owner-reviewed correction of a desktop-mode label before first delivery.
-- The original declaration, proof events and physical browser binding are retained.
create or replace function public.correct_android_viewing_platform(oid uuid, actor text, reason text)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare o orders%rowtype; a email_accounts%rowtype; s otp_sessions%rowtype; assigned timestamptz;
begin
  if nullif(trim(actor),'') is null or length(coalesce(trim(reason),'')) not between 12 and 250 then
    return '{"status":"invalid"}';
  end if;
  select * into a from email_accounts where id=(
    select (array_agg(email_account_id))[1] from account_assignments
    where order_id=oid and released_at is null having count(*)=1
  ) for update;
  select * into o from orders where id=oid for update;
  select assigned_at into assigned from account_assignments where order_id=oid and email_account_id=a.id
    and released_at is null and status not in ('expired','revoked')
    and coalesce(customer_expires_at,o.expires_at)>clock_timestamp() for update;
  select * into s from otp_sessions where account_id=a.id and order_id=oid for update;
  if (a.service_type='crunchyroll' and a.is_active and a.archived_at is null
    and o.service_type='crunchyroll' and o.status='delivered' and o.payment_status='paid'
    and o.expires_at>clock_timestamp() and o.device_locked_at>=assigned
    and o.device_permanently_locked and o.bound_stream_device_type='linux' and o.declared_device_category='linux'
    and o.locked_os_name='Linux' and o.bound_stream_device_name='Linux' and o.declared_device_normalized='Linux'
    and o.otp_used=0 and not o.primary_login_used and o.otp_confirmed_at is null and not o.vault_frozen
    and o.browser_strikes=0 and o.proof_verdict='UNVERIFIED' and o.verified_device_fingerprint is null
    and o.bound_stream_device_fingerprint is null and o.verified_device_os_family is null
    and o.verified_crunchyroll_client is null and not o.crunchyroll_device_permanently_locked
    and o.locked_device_fingerprint_hash is not null and s.binding=o.device_bind_token_hash
    and s.status='blocked_device_mismatch' and s.started_at>=o.device_locked_at
    and s.expires_at<clock_timestamp() and s.sealed is null and s.revealed_at is null
    and s.code_received_at is null and s.device ~* '^android( [0-9.]+)?$'
    and exists(select 1 from device_access_events e where e.order_id=oid and e.account_id=a.id
      and e.decision='session_intent' and e.session_intent_at=s.started_at and e.observed_family='linux'
      and e.physical_core_hash=o.locked_device_fingerprint_hash and e.country_code=o.registered_country_code)
    and not exists(select 1 from device_access_events e where e.order_id=oid
      and (e.otp_delivered_at is not null or e.otp_received_at is not null))
  ) is not true then return '{"status":"ineligible"}'; end if;
  insert into audit_logs(actor_type,action,entity_type,entity_id,metadata)
    values('admin','viewing_platform_corrected','order',oid,jsonb_build_object(
      'admin',actor,'reason',trim(reason),'from','linux','to','android','binding_changed',false,
      'transaction',txid_current()::text));
  update orders set bound_stream_device_type='android',bound_stream_device_name='Android',
    declared_device_category='android',declared_device_normalized='Android' where id=oid;
  return '{"status":"ok"}';
end $$;
revoke all on function public.correct_android_viewing_platform(uuid,text,text) from public,anon,authenticated;
grant execute on function public.correct_android_viewing_platform(uuid,text,text) to service_role;

create or replace function public.enforce_permanent_stream_device()
returns trigger language plpgsql set search_path=public,pg_temp as $$
declare correction boolean:=false;
begin
  if tg_op='INSERT' then
    if new.bound_stream_device_type is not null then new.device_permanently_locked:=true; end if;
    return new;
  end if;
  if old.device_permanently_locked or old.bound_stream_device_type is not null then
    -- Only the audited owner RPC, in the same transaction, can change this label.
    if old.bound_stream_device_type='linux' and new.bound_stream_device_type='android'
      and old.bound_stream_device_fingerprint is null and new.bound_stream_device_fingerprint is null
      and old.otp_used=0 and not old.primary_login_used and old.device_locked_at=new.device_locked_at
      and old.device_bind_token_hash=new.device_bind_token_hash
      and old.locked_device_fingerprint_hash=new.locked_device_fingerprint_hash
      and new.declared_device_category='android' and new.bound_stream_device_name='Android'
      and current_user=pg_get_userbyid((select proowner from pg_proc
        where oid='public.correct_android_viewing_platform(uuid,text,text)'::regprocedure)) then
      select exists(select 1 from public.audit_logs where entity_id=old.id and entity_type='order'
        and action='viewing_platform_corrected' and actor_type='admin'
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
