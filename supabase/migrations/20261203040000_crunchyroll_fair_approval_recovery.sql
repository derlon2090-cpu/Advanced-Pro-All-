begin;

alter table public.orders
  add column if not exists crunchyroll_approval_recoveries_used integer not null default 0
    check (crunchyroll_approval_recoveries_used between 0 and 1);

-- Both the status check and the recovery use the same order lock as approval
-- consumption. A concurrent request cannot reset a freshly opened window.
create or replace function public.crunchyroll_approval_recovery(
  p_order_id uuid, p_account_id uuid, p_token text, p_binding_hash text,
  p_recover boolean default false
) returns jsonb language plpgsql security definer set search_path=public as $$
declare
  v_order public.orders%rowtype;
  v_now timestamptz;
  v_window_end timestamptz;
begin
  perform pg_advisory_xact_lock(hashtextextended('crunchyroll-approval:' || p_order_id::text, 0));
  select * into v_order from public.orders
    where id=p_order_id and tracking_token=p_token for update;
  v_now := clock_timestamp();
  if not found or v_order.device_bind_token_hash is distinct from p_binding_hash
    or v_order.payment_status is distinct from 'paid'
    or v_order.acknowledged_at is null
    or (v_order.expires_at is not null and v_order.expires_at<=v_now)
    or not exists (select 1 from public.account_assignments
      where order_id=p_order_id and email_account_id=p_account_id and released_at is null)
  then return jsonb_build_object('code','SEAT_UNAVAILABLE'); end if;
  if v_order.crunchyroll_approval_consumed_at is null
    or v_order.crunchyroll_approval_count<>1
  then return jsonb_build_object('code','APPROVAL_NOT_CONSUMED'); end if;
  if v_order.crunchyroll_approval_recoveries_used>=1
  then return jsonb_build_object('code','RECOVERY_ALREADY_USED'); end if;
  v_window_end := v_order.crunchyroll_approval_consumed_at + interval '10 minutes';
  if v_now<v_window_end
  then return jsonb_build_object('code','WINDOW_ACTIVE','expiresAt',v_window_end); end if;
  -- Mailbox payloads expire after 24 hours. Beyond that point absence cannot
  -- prove that no message arrived, so require a manual review.
  if v_now>=v_window_end + interval '23 hours'
  then return jsonb_build_object('code','RECOVERY_REVIEW_REQUIRED'); end if;
  perform pg_advisory_xact_lock(hashtextextended('crunchyroll-mail:' || p_account_id::text, 0));
  if exists (select 1 from public.crunchyroll_mailbox_messages
    where email_account_id=p_account_id
      and received_at>=v_order.crunchyroll_approval_consumed_at
      and received_at<v_window_end)
  then return jsonb_build_object('code','EMAIL_RECEIVED'); end if;
  if not p_recover then return jsonb_build_object('code','RECOVERY_AVAILABLE'); end if;

  update public.orders set crunchyroll_approval_consumed_at=null,
    crunchyroll_approval_count=0, crunchyroll_approval_recoveries_used=1,
    crunchyroll_approval_consent_text=null, crunchyroll_approval_device_hash=null,
    updated_at=v_now where id=p_order_id;
  update public.service_reauth_sessions set closed_at=v_now
    where order_id=p_order_id and email_account_id=p_account_id
      and service_type='crunchyroll' and closed_at is null
      and started_at>=v_order.crunchyroll_approval_consumed_at;
  insert into public.audit_logs
    (store_id,actor_type,action,entity_type,entity_id,metadata)
  values (v_order.store_id,'customer','crunchyroll_approval_recovered','order',p_order_id,
    jsonb_build_object('reason','no_email_received_timeout',
      'order_number',v_order.order_number,'consumed_at',v_order.crunchyroll_approval_consumed_at,
      'window_expires_at',v_window_end,'recovered_at',v_now,
      'device_binding_hash',p_binding_hash,'recovery_count',1));
  return jsonb_build_object('code','OK','recoveriesRemaining',0);
end $$;

create or replace function public.lock_crunchyroll_mail_insertion()
returns trigger language plpgsql set search_path=public as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('crunchyroll-mail:' || new.email_account_id::text, 0));
  return new;
end $$;
drop trigger if exists lock_crunchyroll_mail_insertion on public.crunchyroll_mailbox_messages;
create trigger lock_crunchyroll_mail_insertion before insert on public.crunchyroll_mailbox_messages
  for each row execute function public.lock_crunchyroll_mail_insertion();

revoke all on function public.crunchyroll_approval_recovery(uuid,uuid,text,text,boolean)
  from public,anon,authenticated;
grant execute on function public.crunchyroll_approval_recovery(uuid,uuid,text,text,boolean)
  to service_role;

create or replace function public.protect_crunchyroll_consent_audit()
returns trigger language plpgsql set search_path=public as $$
begin
  if old.action in ('crunchyroll_vault_consent','crunchyroll_approval_consumed',
    'crunchyroll_approval_recovered') then
    raise exception 'Crunchyroll consent audit records are immutable';
  end if;
  if tg_op='UPDATE' then return new; end if;
  return old;
end $$;
drop trigger if exists protect_crunchyroll_consent_audit on public.audit_logs;
create trigger protect_crunchyroll_consent_audit before update or delete on public.audit_logs
  for each row execute function public.protect_crunchyroll_consent_audit();

commit;
