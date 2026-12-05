begin;

alter table public.mail_delivery_logs drop constraint if exists mail_delivery_logs_category_check;
alter table public.mail_delivery_logs add constraint mail_delivery_logs_category_check
  check (category in ('approved_login','verification_code','critical_blocked','unmatched_email','crunchyroll_login_failed'));

alter table public.orders add column if not exists reopen_locked boolean not null default false;

create or replace function public.crunchyroll_approval_window_v2(
  p_action text, p_order_id uuid, p_account_id uuid default null,
  p_token text default null, p_binding_hash text default null,
  p_country text default null, p_message_id uuid default null, p_reason text default null
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  o public.orders%rowtype;
  a public.email_accounts%rowtype;
  w public.service_reauth_sessions%rowtype;
  v_now timestamptz;
  v_status text;
  v_match boolean := false;
  v_click boolean := false;
  v_retry_at timestamptz;
  v_admin boolean := p_action = 'admin_grant';
  v_override boolean := false;
  v_late public.crunchyroll_mailbox_messages%rowtype;
begin
  if p_action not in ('status','arrive','open','reopen','admin_grant') then
    return jsonb_build_object('code','SEAT_UNAVAILABLE');
  end if;
  perform pg_advisory_xact_lock(hashtextextended('crunchyroll-approval:' || p_order_id::text, 0));
  if v_admin then
    select email_account_id into p_account_id from public.account_assignments
      where order_id=p_order_id and released_at is null limit 1;
  end if;
  -- Match the existing seat RPC's account-before-order lock order.
  select * into a from public.email_accounts where id=p_account_id for update;
  if not found then return jsonb_build_object('code','SEAT_UNAVAILABLE'); end if;
  select * into o from public.orders where id=p_order_id for update;
  v_now := clock_timestamp();
  if not found or o.service_type::text is distinct from 'crunchyroll'
    or o.device_bind_token_hash is null
    or (not v_admin and (o.tracking_token is distinct from p_token or o.device_bind_token_hash is distinct from p_binding_hash))
    or o.payment_status is distinct from 'paid' or o.acknowledged_at is null
    or o.status::text not in ('active','delivered','no_security_action','security_action_required','awaiting_customer','follow_up_complete')
    or o.expires_at <= v_now or o.cooldown_until > v_now
    or not exists (select 1 from public.account_assignments where order_id=o.id and email_account_id=a.id and released_at is null)
  then return jsonb_build_object('code','SEAT_UNAVAILABLE'); end if;

  if p_action in ('reopen','admin_grant') and (o.reopen_locked or exists (
    select 1 from public.service_reauth_sessions as prior
      where prior.order_id=o.id and prior.service_type='crunchyroll'
        and (prior.matched_approval_message_id is not null or prior.approval_clicked_at is not null)
  ) or exists (select 1 from public.audit_logs where entity_type='order' and entity_id=o.id
    and action='crunchyroll_approval_link_opened')) then
    update public.orders set reopen_locked=true, approval_window_admin_grant=false where id=o.id;
    insert into public.audit_logs(store_id,actor_type,action,entity_type,entity_id,metadata)
    values(o.store_id,case when v_admin then 'admin' else 'customer' end,'crunchyroll_approval_reopen_denied','order',o.id,
      jsonb_build_object('reason','reopen_denied_already_approved'));
    return jsonb_build_object('code','WINDOW_REOPEN_LOCKED','reopenLocked',true);
  end if;

  if o.crunchyroll_approval_consumed_at is null or o.crunchyroll_approval_count <> 1 then
    if p_action='status' then return jsonb_build_object('code','OK','status','ready','serverNow',v_now); end if;
    return jsonb_build_object('code','RESET_NOT_READY');
  end if;
  select * into w from public.service_reauth_sessions
    where order_id=o.id and email_account_id=a.id and service_type='crunchyroll'
      and expires_at > o.crunchyroll_approval_consumed_at
    order by started_at desc limit 1 for update;
  if not found then
    return jsonb_build_object('code',case when p_action='status' then 'OK' else 'WINDOW_EXHAUSTED' end,
      'status','exhausted','serverNow',v_now);
  end if;
  v_retry_at := w.expires_at + interval '60 seconds';

  v_click := w.approval_clicked_at is not null or exists (
    select 1 from public.audit_logs where entity_type='order' and entity_id=o.id
      and action='crunchyroll_approval_link_opened' and created_at>=w.started_at and created_at<w.expires_at
  );
  v_match := w.matched_approval_message_id is not null;
  if p_action in ('arrive','open') then
    if w.closed_at is not null or w.expires_at<=v_now or p_message_id is null
      or (p_action='open' and not v_match)
      or (v_match and p_message_id <> w.matched_approval_message_id)
      or not exists (
        select 1 from public.crunchyroll_mailbox_messages m
        where m.id=p_message_id and m.email_account_id=a.id and m.received_at>=w.started_at
          and m.received_at<w.expires_at and m.expires_at>v_now and m.has_approval_action is true
          and m.screen_category=o.bound_stream_device_type
          and m.screen_fingerprint=o.bound_stream_device_fingerprint
          and (m.screen_country_code is null or m.screen_country_code=o.registered_country_code)
      ) then return jsonb_build_object('code','MAIL_CHANGED'); end if;
    if p_action='open' and (upper(coalesce(p_country,'')) !~ '^[A-Z]{2}$'
      or upper(p_country)='XX' or upper(p_country) is distinct from upper(o.registered_country_code)) then
      return jsonb_build_object('code','RESET_COUNTRY_MISMATCH');
    end if;
    if p_action='open' and v_click then return jsonb_build_object('code','WINDOW_ALREADY_OPENED'); end if;
    update public.service_reauth_sessions set matched_approval_message_id=p_message_id,
      approval_clicked_at=case when p_action='open' then v_now else approval_clicked_at end where id=w.id;
    update public.orders set reopen_locked=true,approval_window_admin_grant=false where id=o.id;
    if p_action='open' then
      insert into public.audit_logs(store_id,actor_type,action,entity_type,entity_id,metadata)
      values(o.store_id,'customer','crunchyroll_approval_link_opened','order',o.id,
        jsonb_build_object('message_id',p_message_id,'window_id',w.id));
      insert into public.audit_logs(store_id,actor_type,action,entity_type,entity_id,metadata)
      values(o.store_id,'customer','approval_confirmed','order',o.id,
        jsonb_build_object('message_id',p_message_id,'window_id',w.id,'scope','official_link_opened'));
    end if;
    return jsonb_build_object('code','OK','status',case when p_action='open' or v_click then 'link_opened' else 'arrived' end,'reopenLocked',true);
  end if;

  if v_click then v_status := 'link_opened';
  elsif w.expires_at>v_now and w.closed_at is null then
    v_status := case when v_match then 'arrived' else 'waiting' end;
  elsif w.expires_at<=v_now and v_now<w.expires_at+interval '23 hours' then
    -- Include matching mail received while the tab was in the background.
    -- Missing country on legacy rows is conservatively handled as possible matching mail.
    perform pg_advisory_xact_lock(hashtextextended('crunchyroll-mail:' || a.id::text, 0));
    v_match := v_match or exists (
      select 1 from public.crunchyroll_mailbox_messages m
      where m.email_account_id=a.id and m.received_at>=w.started_at and m.received_at<w.expires_at
        and m.has_approval_action is true and m.screen_category=o.bound_stream_device_type
        and m.screen_fingerprint is not null
        and (o.bound_stream_device_fingerprint is null or m.screen_fingerprint=o.bound_stream_device_fingerprint)
        and (m.screen_country_code is null or m.screen_country_code=o.registered_country_code)
        and not exists (
          select 1 from public.account_assignments x join public.orders other on other.id=x.order_id
          where x.email_account_id=a.id and x.released_at is null and other.id<>o.id
            and other.payment_status='paid' and (other.expires_at is null or other.expires_at>v_now)
            and other.bound_stream_device_fingerprint=m.screen_fingerprint
        )
    );
    -- Short grace for a verified late message. Keep the original session and
    -- do not spend a reopening attempt or grant a new ten-minute window.
    if p_action in ('status','reopen') and not o.reopen_locked and
      upper(coalesce(p_country,'')) ~ '^[A-Z]{2}$' and upper(p_country)<>'XX'
      and upper(p_country)=upper(o.registered_country_code)
      and p_binding_hash=o.crunchyroll_approval_device_hash
      and v_now<w.expires_at+interval '120 seconds' then
      select m.* into v_late from public.crunchyroll_mailbox_messages m
       where m.email_account_id=a.id and m.received_at>=greatest(w.started_at,w.expires_at-interval '60 seconds')
         and m.received_at<w.expires_at+interval '60 seconds' and m.received_at<=v_now and m.expires_at>v_now
         and m.has_approval_action is true and m.screen_category=o.bound_stream_device_type
         and m.screen_fingerprint=o.bound_stream_device_fingerprint
         and upper(m.screen_country_code)=upper(o.registered_country_code)
         and not exists (select 1 from public.account_assignments x join public.orders other on other.id=x.order_id
           where x.email_account_id=a.id and x.released_at is null and other.id<>o.id and other.payment_status='paid'
             and (other.expires_at is null or other.expires_at>v_now) and other.bound_stream_device_fingerprint=m.screen_fingerprint)
       order by m.received_at desc limit 1;
      if found and (a.account_mode='private' or not exists (
        select 1 from public.service_reauth_sessions x where x.email_account_id=a.id and x.order_id<>o.id
          and x.service_type='crunchyroll' and x.closed_at is null and x.expires_at>v_now
      )) then
        update public.service_reauth_sessions set matched_approval_message_id=v_late.id,
          expires_at=least(w.expires_at+interval '120 seconds',v_late.expires_at)
          where id=w.id and closed_at is null returning * into w;
        if found then
          update public.orders set reopen_locked=true,approval_window_admin_grant=false where id=o.id;
          insert into public.audit_logs(store_id,actor_type,action,entity_type,entity_id,metadata)
          values(o.store_id,'customer','crunchyroll_approval_late_message_found','order',o.id,jsonb_build_object('window_id',w.id));
          return jsonb_build_object('code','OK','status','arrived','expiresAt',w.expires_at,'startedAt',w.started_at,'serverNow',v_now,'reopenLocked',true,'matchedMessageId',v_late.id);
        end if;
      end if;
    end if;
    v_status := case when o.reopen_locked or v_match then 'expired_locked' when o.empty_reopen_count>=2 and not o.approval_window_admin_grant then 'exhausted' else 'expired_empty' end;
  else v_status := 'review_required';
  end if;

  if p_action='status' and v_status='waiting' and w.approval_delay_noted_at is null
    and v_now >= w.started_at + interval '5 minutes' then
    update public.service_reauth_sessions set approval_delay_noted_at=v_now where id=w.id;
    insert into public.audit_logs(store_id,actor_type,action,entity_type,entity_id,metadata)
    values(o.store_id,'system','crunchyroll_approval_window_delayed','order',o.id,
      jsonb_build_object('window_id',w.id));
  end if;

  if v_match or v_click then
    update public.orders set reopen_locked=true,approval_window_admin_grant=false where id=o.id;
  end if;
  if p_action in ('reopen','admin_grant') and v_status in ('expired_locked','link_opened') then
    insert into public.audit_logs(store_id,actor_type,action,entity_type,entity_id,metadata)
    values(o.store_id,case when v_admin then 'admin' else 'customer' end,'crunchyroll_approval_reopen_denied','order',o.id,
      jsonb_build_object('reason','reopen_denied_already_approved','window_id',w.id));
    return jsonb_build_object('code','WINDOW_REOPEN_LOCKED','reopenLocked',true);
  end if;

  if v_admin then
    if v_status not in ('expired_empty','exhausted') then
      return jsonb_build_object('code','WINDOW_NOT_ELIGIBLE');
    end if;
    -- The customer still starts the window from their verified session.
    update public.orders set empty_reopen_count=0, approval_window_admin_grant=true, updated_at=v_now where id=o.id;
    insert into public.audit_logs(store_id,actor_type,action,entity_type,entity_id,metadata)
    values(o.store_id,'admin','crunchyroll_approval_window_granted','order',o.id,
      jsonb_build_object('reason',left(coalesce(p_reason,''),1000),'window_id',w.id));
    return jsonb_build_object('code','OK');
  end if;

  if v_status in ('expired_empty','expired_locked','exhausted','review_required')
    and o.last_window_expired_at is distinct from w.expires_at and w.expires_at<=v_now then
    update public.orders set last_window_expired_at=w.expires_at where id=o.id;
    insert into public.audit_logs(store_id,actor_type,action,entity_type,entity_id,metadata)
    values(o.store_id,'system','crunchyroll_approval_window_expired','order',o.id,
      jsonb_build_object('status',v_status,'window_id',w.id));
  end if;

  if p_action='reopen' then
    v_override := o.approval_window_admin_grant and v_status='exhausted';
    if v_status <> 'expired_empty' and not v_override then
      insert into public.audit_logs(store_id,actor_type,action,entity_type,entity_id,metadata)
      values(o.store_id,'customer','crunchyroll_approval_reopen_denied','order',o.id,jsonb_build_object('reason',v_status,'window_id',w.id));
      return jsonb_build_object('code','WINDOW_NOT_ELIGIBLE','status',v_status);
    end if;
    if upper(coalesce(p_country,'')) !~ '^[A-Z]{2}$' or upper(p_country)='XX'
      or upper(p_country) is distinct from upper(o.registered_country_code)
      or o.crunchyroll_approval_device_hash is distinct from p_binding_hash then
      insert into public.audit_logs(store_id,actor_type,action,entity_type,entity_id,metadata)
      values(o.store_id,'customer','crunchyroll_approval_reopen_denied','order',o.id,jsonb_build_object('reason','binding_or_country_mismatch','window_id',w.id));
      return jsonb_build_object('code','RESET_COUNTRY_MISMATCH');
    end if;
    if not o.approval_window_admin_grant and v_now < v_retry_at then
      insert into public.audit_logs(store_id,actor_type,action,entity_type,entity_id,metadata)
      values(o.store_id,'customer','crunchyroll_approval_reopen_denied','order',o.id,jsonb_build_object('reason','cooldown','window_id',w.id));
      return jsonb_build_object('code','WINDOW_COOLDOWN','retryAt',v_retry_at);
    end if;
    if a.is_active is not true or a.archived_at is not null
      or coalesce(a.integrity_status,'healthy') <> 'healthy'
      or a.operational_status='quarantined' or o.bound_stream_device_type is null then
      return jsonb_build_object('code','ACCOUNT_UNHEALTHY');
    end if;
    if a.account_mode is distinct from 'private' and exists (
      select 1 from public.service_reauth_sessions x join public.account_assignments aa
        on aa.order_id=x.order_id and aa.email_account_id=x.email_account_id and aa.released_at is null
      where x.email_account_id=a.id and x.order_id<>o.id and x.service_type='crunchyroll'
        and x.closed_at is null and x.expires_at>v_now
    ) then return jsonb_build_object('code','REAUTH_BUSY'); end if;

    update public.service_reauth_sessions set closed_at=v_now where id=w.id and closed_at is null;
    insert into public.service_reauth_sessions(order_id,email_account_id,service_type,started_at,expires_at)
      values(o.id,a.id,'crunchyroll',v_now,v_now+interval '10 minutes') returning * into w;
    update public.orders set crunchyroll_approval_consumed_at=v_now,
      empty_reopen_count=empty_reopen_count+(case when not o.approval_window_admin_grant then 1 else 0 end),
      approval_window_admin_grant=false, updated_at=v_now where id=o.id returning * into o;
    insert into public.audit_logs(store_id,actor_type,action,entity_type,entity_id,metadata)
    values(o.store_id,'customer','crunchyroll_approval_window_reopened','order',o.id,
      jsonb_build_object('reason','reopen_empty_allowed','prior_status',v_status,'window_id',w.id,'empty_reopen_count',o.empty_reopen_count));
    v_status := 'waiting';
    v_retry_at := w.expires_at+interval '60 seconds';
  end if;

  return jsonb_build_object('code','OK','status',v_status,'serverNow',v_now,'expiresAt',w.expires_at,
    'startedAt',w.started_at,'retryAt',case when o.approval_window_admin_grant then null else v_retry_at end,
    'emptyRemaining',case when o.reopen_locked or v_match or v_click then 0 else 2-o.empty_reopen_count end,
    'reopenLocked',o.reopen_locked or v_match or v_click,'adminGrant',o.approval_window_admin_grant,
    'matchedMessageId',case when v_status='arrived' then w.matched_approval_message_id else null end);
end $$;

revoke all on function public.crunchyroll_approval_window_v2(text,uuid,uuid,text,text,text,uuid,text) from public,anon,authenticated;
grant execute on function public.crunchyroll_approval_window_v2(text,uuid,uuid,text,text,text,uuid,text) to service_role;

-- Keep older deployed entry points on the same guard after this upgrade.
create or replace function public.crunchyroll_approval_window(
  p_action text, p_order_id uuid, p_account_id uuid default null,
  p_token text default null, p_binding_hash text default null,
  p_country text default null, p_message_id uuid default null, p_reason text default null
) returns jsonb language sql security definer set search_path = public, pg_temp as $$
  select public.crunchyroll_approval_window_v2(p_action,p_order_id,p_account_id,p_token,p_binding_hash,p_country,p_message_id,p_reason)
$$;
revoke all on function public.crunchyroll_approval_window(text,uuid,uuid,text,text,text,uuid,text) from public,anon,authenticated;
grant execute on function public.crunchyroll_approval_window(text,uuid,uuid,text,text,text,uuid,text) to service_role;

create or replace function public.verify_crunchyroll_vault_last4(p_order_id uuid, p_last4 text)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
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
    from public.orders where id = p_order_id and lower(service_type::text) = 'crunchyroll';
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
  v_locked_until := case when v_failures >= 5 then v_now + interval '5 minutes' end;
  update public.order_phone_verification_locks
    set failed_attempts=v_failures,locked_until=v_locked_until,updated_at=v_now where order_id=p_order_id;

  if v_locked_until is not null then
    insert into public.audit_logs(actor_type,action,entity_type,entity_id,metadata)
      values('customer','crunchyroll_vault_last4_locked','order',p_order_id,jsonb_build_object('attempts',5,'locked_until',v_locked_until));
    insert into public.admin_notifications
      (dedupe_key,category,severity,title,message,source,entity_type,entity_id,action_tab,action_ref_id,is_read,read_at,updated_at)
    values
      ('phone-last4-lock:'||p_order_id::text||':'||extract(epoch from v_locked_until)::bigint,
       'security','critical','قفل تحقق أمني بعد 5 محاولات فاشلة',
       'تم قفل التحقق للطلب #'||ltrim(v_order_number,'#')||' لمدة 5 دقائق بعد محاولات تخمين آخر 4 أرقام.',
       'phone-verification-security','order',p_order_id,'orders',p_order_id::text,false,null,v_now)
    on conflict (dedupe_key) do update set is_read=false,read_at=null,updated_at=excluded.updated_at;
    return jsonb_build_object('status','locked','retry_after',300,'attempts_remaining',0);
  end if;
  return jsonb_build_object('status','invalid','attempts_remaining',5-v_failures);
end $$;
revoke all on function public.verify_crunchyroll_vault_last4(uuid,text) from public, anon, authenticated;
grant execute on function public.verify_crunchyroll_vault_last4(uuid,text) to service_role;

commit;
