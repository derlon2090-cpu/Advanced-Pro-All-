begin;
set local lock_timeout = '3s';

-- Private viewing choices are per login. Keep the trusted portal device and
-- the permanent shared-profile device lock independent of these selections.
alter table public.orders
  add column if not exists private_viewing_category text,
  add column if not exists private_viewing_label text;

do $install$
declare wrapper text; ddl text := $definition$create or replace function public.otp_gate(p_action text,p_account uuid,p_order uuid,p_data jsonb)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare
  exclusive_access boolean;
  reader otp_sessions; a email_accounts; o orders; s otp_sessions; policy otp_policy;
  t timestamptz; arrived timestamptz; live boolean; danger boolean; window_seconds integer;
  event text; evidence jsonb; proof jsonb; summary jsonb; blocked boolean; payload jsonb;
  candidates uuid[]; target uuid:=p_order; delay integer; family text;
begin
  select * into a from email_accounts where id=p_account for update;
  if not found or a.service_type<>'crunchyroll' then return '{"status":"missing"}'; end if;
  select * into strict policy from otp_policy where account_mode=coalesce(a.account_mode::text,'shared') for share;

  t:=clock_timestamp();
  select * into reader from otp_sessions where account_id=p_account
    and (status in ('waiting','approved','allowed_with_note') or
      (status='revealed' and code_received_at is not null and expires_at>t and reveal_expires_at>t and sealed is not null))
    for update;
  if reader.status='waiting' and reader.expires_at<=t then
    update otp_sessions set status='expired' where account_id=p_account and order_id=reader.order_id;
    update orders set empty_window_retries=case when empty_window_day=reader.expires_at::date then empty_window_retries+1 else 1 end,
      empty_window_day=reader.expires_at::date where id=reader.order_id;
    reader:=null;
  elsif reader.status in ('approved','allowed_with_note') and reader.reveal_expires_at<=t then
    update otp_sessions set status='revealed',sealed=null where account_id=p_account and order_id=reader.order_id;
    reader:=null;
  end if;
  live:=reader.order_id is not null;
  if p_action='mail' then
    s:=reader;
    target:=null;
    if p_data ? 'pre_window_received_at' or p_data->>'received_at' is null then return '{"status":"ignored_other"}'; end if;
  else
    select * into s from otp_sessions where account_id=p_account and order_id=target;
  end if;
  if p_action='mail' then
    arrived:=(p_data->>'received_at')::timestamptz;
    insert into otp_receipts(message_id) values (p_data->>'message_id') on conflict do nothing;
    if not found then return '{"status":"duplicate"}'; end if;
    evidence:=(p_data - 'sealed' - 'browser' - 'family' - 'country')||jsonb_build_object('account_email',a.mailbox_alias);
    danger:=p_data->>'kind'='forbidden_account_action';
    if p_data->>'kind'='login_confirmed' then
      -- Never attribute an ambiguous confirmation to the next reader.
      select array_agg(order_id) into candidates from otp_sessions
        where account_id=p_account and status in ('approved','allowed_with_note','revealed')
        and arrived between coalesce(code_received_at,started_at) and started_at+interval '10 minutes';
      if cardinality(candidates)=1 then
        select * into s from otp_sessions where account_id=p_account and order_id=candidates[1];
      elsif cardinality(candidates)>1 or not coalesce((p_data->>'browser')::boolean,false) then
        return '{"status":"ignored_other"}';
      end if;
    end if;
    if s.order_id is not null and p_data->>'kind'='login_confirmed' and arrived between s.started_at and t
      and arrived>=t-interval '10 minutes' and s.status in ('approved','allowed_with_note','revealed') then
      target:=s.order_id;
    elsif live and arrived>=s.started_at and arrived<=t and arrived<s.expires_at and (danger or s.status='waiting'
        or (p_data->>'kind'='login_otp' and s.code_received_at is not null and s.reveal_expires_at>t)) then
      target:=s.order_id;
    elsif danger then
      select array_agg(distinct l.entity_id) into candidates from audit_logs l
        join account_assignments x on x.order_id=l.entity_id and x.email_account_id=p_account and x.released_at is null
        where l.action='crunchyroll_vault_consent' and l.metadata->>'account_id'=p_account::text
        and l.created_at between arrived-interval '180 seconds' and arrived;
      if cardinality(candidates)=1 then target:=candidates[1]; end if;
    end if;
    if not exists(select from account_assignments where order_id=target and email_account_id=p_account and released_at is null) then
      event:=case when danger then 'unsolicited_hijack_attempt' else 'unsolicited_otp_attempt' end;
      if danger then update email_accounts set operational_status='quarantined' where id=p_account; end if;
      insert into audit_logs(actor_type,action,entity_type,entity_id,metadata)
        values('system',event,'email_account',p_account,evidence);
      insert into admin_notifications(dedupe_key,category,severity,title,message,source,entity_type,entity_id)
        values('otp:'||(p_data->>'message_id'),'security','critical',case when danger then 'محاولة تغيير حساب خارج البوابة' else 'محاولة طلب كود خارج البوابة' end,
        concat_ws(' · ',a.mailbox_alias,p_data->>'reported_device_os',p_data->>'reported_location'),'otp','email_account',p_account);
      return jsonb_build_object('status',event);
    end if;
  end if;
  select * into o from orders where id=target for update;
  if not found then return '{"status":"missing"}'; end if;
  if p_action in ('exceptional_reset','unfreeze') then
    update orders set otp_used=case when p_action='exceptional_reset' then 0 else otp_used end,
      primary_login_used=case when p_action='exceptional_reset' then false else primary_login_used end,
      reset_login_used=case when p_action='exceptional_reset' then false else reset_login_used end,
      vault_frozen=case when p_action='unfreeze' then false else vault_frozen end,
      browser_strikes=case when p_action='unfreeze' then 0 else browser_strikes end,
      otp_reason=case when p_action='unfreeze' then null else otp_reason end where id=target;
    if p_action in ('unfreeze','exceptional_reset') then delete from otp_sessions where order_id=target; end if;
    insert into audit_logs(actor_type,action,entity_type,entity_id,metadata) values('system','otp_'||p_action,'order',target,p_data);
    return '{"status":"ok"}';
  end if;
  if not exists(select from account_assignments where order_id=target and email_account_id=p_account and released_at is null
      and coalesce(customer_expires_at,o.expires_at)>t and status not in ('expired','revoked') for share)
      or o.payment_status is distinct from 'paid' or o.expires_at<=t or o.status::text in ('failed','suspended_security','cancelled','expired','suspended')
      or not a.is_active or a.archived_at is not null then return '{"status":"inactive"}'; end if;
  if p_action<>'mail' and (a.operational_status='quarantined' or coalesce(a.integrity_status,'healthy')<>'healthy') then
    return '{"status":"inactive"}';
  end if;
  if o.requested_account_mode is distinct from a.account_mode
    or (o.tier_type is not null and (o.tier_type='private_account')<>(a.account_mode='private')) then
    return '{"status":"inactive"}';
  end if;
  exclusive_access:=a.account_mode='private';
  if exclusive_access then
    o.bound_stream_device_type:=coalesce(o.private_viewing_category,o.bound_stream_device_type);
  end if;
  if o.vault_frozen then return jsonb_build_object('status','frozen','reason',o.otp_reason); end if;
  summary:=jsonb_build_object('remaining',case when not exclusive_access then greatest(0,policy.quota-o.otp_used) end,
    'quota',case when not exclusive_access then policy.quota end,
    'browser_strikes',o.browser_strikes,'allow_browser_login',policy.allow_browser_login,
    'primary_login_used',o.primary_login_used,'reset_login_used',o.reset_login_used,
    'empty_window_retries',case when o.empty_window_day=t::date then o.empty_window_retries else 0 end,
    'window_started_at',s.started_at,'server_now',t,'confirmed_at',o.otp_confirmed_at,'reported_location',o.otp_confirmed_location,
    'verified_crunchyroll_client',o.verified_crunchyroll_client);
  if p_action='mail' then
    -- An informational browser notice is not a request for an OTP.
    if s.status='waiting' and p_data->>'kind'='login_confirmed' and not policy.allow_browser_login
      and (p_data->>'browser')::boolean then
      update otp_sessions set status='blocked_browser', sealed=null, reveal_expires_at=null,
        device=null,location=null where account_id=p_account and order_id=target;
      insert into audit_logs(actor_type,action,entity_type,entity_id,metadata)
        values('system','browser_login_notice','order',target,evidence);
      insert into admin_notifications(dedupe_key,category,severity,title,message,source,entity_type,entity_id)
        values('otp:'||(p_data->>'message_id'),'security','warning','تنبيه دخول من متصفح',
          concat_ws(' · ',o.order_number,p_data->>'reported_device_os',p_data->>'reported_location'),'otp','order',target);
      return jsonb_build_object('status','blocked_browser','order_id',target);
    end if;
    if p_data->>'kind'='login_confirmed' then
      if s.order_id is distinct from target or s.status not in ('approved','allowed_with_note','revealed') then
        return summary||'{"status":"ignored_other"}'::jsonb;
      end if;
      if s.binding is distinct from o.device_bind_token_hash
        or o.bound_stream_device_type is null
        or (p_data->>'family') is distinct from o.bound_stream_device_type::text
        or (p_data->>'country') is distinct from upper(o.registered_country_code)
        or p_data->>'country' is null
        or (not policy.allow_browser_login and (p_data->>'browser')::boolean) then
        insert into audit_logs(actor_type,action,entity_type,entity_id,metadata)
          values('system','otp_confirmation_mismatch','order',target,'{}'::jsonb);
        return '{"status":"otp_confirmation_mismatch"}'::jsonb;
      end if;
      update otp_sessions set sealed=null,status='login_confirmed',expires_at=t,reveal_expires_at=t where account_id=p_account and order_id=target;
      update orders set primary_login_used=true,
        verified_device_fingerprint=coalesce(verified_device_fingerprint,locked_device_fingerprint_hash,device_bind_token_hash),
        verified_device_os_family=case when exclusive_access then p_data->>'family'
          else coalesce(verified_device_os_family,coalesce(bound_stream_device_type::text,p_data->>'family')) end,
        verified_crunchyroll_client=case when exclusive_access then s.device else coalesce(verified_crunchyroll_client,s.device) end,
        verified_country=coalesce(verified_country,p_data->>'country'),
        otp_confirmed_at=t,otp_confirmed_location=p_data->>'reported_location' where id=target;
      insert into audit_logs(actor_type,action,entity_type,entity_id,metadata)
        values('system','login_confirmed','order',target,evidence);
      return jsonb_build_object('status','login_confirmed','order_id',target);
    end if;
    if danger then event:='forbidden_email_action';
    elsif not policy.allow_browser_login and (p_data->>'browser')::boolean then
      event:='browser_login_attempt';
      o.browser_strikes:=o.browser_strikes+1;
    else
      family:=coalesce(o.bound_stream_device_type::text,
        case when o.locked_os_name ~* 'iphone|ipad|ios|mac' then 'apple'
          when o.locked_os_name ~* 'android' then 'android' when o.locked_os_name ~* 'windows' then 'windows'
          when o.locked_os_name ~* 'linux' then 'linux' end);
      if (p_data->>'country') is distinct from upper(o.registered_country_code) or p_data->>'country' is null
        or family is null or family='other' or (p_data->>'family') is distinct from family then event:='blocked';
      elsif o.registered_city_name is not null and lower(o.registered_city_name)<>lower(split_part(replace(p_data->>'reported_location','،',','),',',1))
        then event:='allowed_with_note';
      else event:='approved'; end if;
    end if;
    if not exclusive_access and o.primary_login_used and (p_data->>'reported_device_os' is distinct from o.verified_crunchyroll_client
      or (p_data->>'family') is distinct from o.verified_device_os_family
      or (p_data->>'country') is distinct from o.verified_country) and not danger and event<>'browser_login_attempt' then event:='device_mismatch_otp'; end if;
    -- A resend may replace the secret only inside the original locked window.
    if not danger and s.status in ('approved','allowed_with_note','revealed') then
      if arrived<s.code_received_at or (arrived=s.code_received_at and
          (s.code_imap_uid is null or coalesce((p_data->>'imap_uid')::bigint,0)<=s.code_imap_uid)) then
        return '{"status":"older_code"}'::jsonb;
      end if;
      if event not in ('approved','allowed_with_note') or s.binding is distinct from o.device_bind_token_hash
        or s.device is distinct from p_data->>'reported_device_os'
        or s.location is distinct from p_data->>'reported_location'
        or p_data->'sealed' is null then
        insert into audit_logs(actor_type,action,entity_type,entity_id,metadata)
          values('system','otp_resend_mismatch','order',target,'{}'::jsonb);
        return '{"status":"otp_resend_mismatch"}'::jsonb;
      end if;
      update otp_sessions set sealed=p_data->'sealed',code_received_at=arrived,
        code_imap_uid=(p_data->>'imap_uid')::bigint where account_id=p_account and order_id=target;
      insert into audit_logs(actor_type,action,entity_type,entity_id,metadata)
        values('system','otp_code_updated','order',target,'{}'::jsonb);
      return jsonb_build_object('status',event,'order_id',target);
    end if;
    blocked:=danger;
    select metadata into proof from audit_logs where entity_id=target and action='crunchyroll_vault_consent'
      and metadata->>'account_id'=p_account::text and created_at<=arrived order by created_at desc limit 1;
    evidence:=evidence||jsonb_build_object('browser_strikes',o.browser_strikes,'consent_ip',proof->>'consent_ip',
      'device_fingerprint',proof->>'device_fingerprint','classification',case when blocked then 'مخالف موثّق' end);
    update orders set browser_strikes=o.browser_strikes,vault_frozen=blocked,
      reset_login_used=reset_login_used or blocked or (not exclusive_access and o.primary_login_used and event in ('approved','allowed_with_note')),
      otp_used=otp_used+case when event in ('approved','allowed_with_note','browser_login_attempt') then 1 else 0 end,
      warranty_voided=warranty_voided or blocked, has_warranty=has_warranty and not blocked,
      otp_reason=case when blocked then event end where id=target;
    update otp_sessions set status=case
      when event='browser_login_attempt' then 'blocked_browser'
      when event in ('blocked','device_mismatch_otp') and (p_data->>'country' is null or
        (p_data->>'country') is distinct from upper(o.registered_country_code)) then 'blocked_country'
      when event in ('blocked','device_mismatch_otp') then 'blocked_device_mismatch'
      else event end,
      code_received_at=case when event in ('approved','allowed_with_note') then arrived end,
      code_imap_uid=(p_data->>'imap_uid')::bigint,
      sealed=case when event in ('approved','allowed_with_note') then p_data->'sealed' end,
      reveal_expires_at=case when event in ('approved','allowed_with_note') then t+interval '180 seconds' end,
      device=p_data->>'reported_device_os',location=p_data->>'reported_location'
      where account_id=p_account and order_id=target;
    insert into audit_logs(actor_type,action,entity_type,entity_id,metadata) values('system',event,'order',target,evidence);
    if event not in ('approved','allowed_with_note') then
      insert into admin_notifications(dedupe_key,category,severity,title,message,source,entity_type,entity_id)
        values('otp:'||(p_data->>'message_id'),'security',case when blocked then 'critical' else 'warning' end,
          case when blocked then 'مخالف موثّق · جُمّدت الخزنة وأُلغي الضمان' else 'حُجب كود الدخول' end,
          concat_ws(' · ',o.order_number,event,p_data->>'reported_device_os',p_data->>'reported_location'),'otp','order',target);
    end if;
    return jsonb_build_object('status',event,'order_id',target);
  end if;
  if (p_data->>'binding') is distinct from o.device_bind_token_hash or o.device_bind_token_hash is null
    or (p_data->>'allow_browser_login')::boolean is distinct from policy.allow_browser_login then return '{"status":"consent_required"}'; end if;
  if p_action='consent' then
    if p_data->>'consent_type'='vault' and s.binding=o.device_bind_token_hash and
      s.consent_hash is distinct from p_data->>'consent_text_hash' then
      update otp_sessions set consent_hash=p_data->>'consent_text_hash' where account_id=p_account and order_id=target;
      s.consent_hash:=p_data->>'consent_text_hash';
    end if;
    insert into audit_logs(actor_type,action,entity_type,entity_id,metadata)
      values('customer','crunchyroll_vault_consent','order',target,(p_data-'binding')||jsonb_build_object('account_id',p_account,'consent_accepted_at',t));
  end if;
  select metadata into proof from audit_logs where entity_id=target and action='crunchyroll_vault_consent'
    and metadata->>'account_id'=p_account::text and metadata->>'device_binding_hash'=o.device_bind_token_hash
    and metadata->>'consent_text_hash'=p_data->>'consent_text_hash' and metadata->>'consent_version'=p_data->>'consent_version'
    and created_at>case
      -- A poll can finish the window already authorized on this device.
      when p_action in ('request','poll') and s.status='expired' and o.empty_window_retries=1
        and s.binding=o.device_bind_token_hash and s.consent_hash=p_data->>'consent_text_hash'
        and t<=s.expires_at+interval '10 minutes' then s.started_at
      when p_action in ('poll','cancel') and s.order_id=target and s.binding=o.device_bind_token_hash
        and s.consent_hash=p_data->>'consent_text_hash' and t<=s.expires_at+interval '3 minutes'
      then least(t,s.started_at) else t end - interval '10 minutes' order by created_at desc limit 1;
  if proof is null then return '{"status":"consent_required"}'; end if;
  if p_action='consent' then return summary||'{"status":"ok"}'::jsonb; end if;
  if p_action='verify_device' then
    if coalesce(p_data->>'device_category','') not in ('tv','apple','android','windows','linux','chromeos','console')
      or length(coalesce(p_data->>'device_label','')) not between 2 and 100 then return '{"status":"locked"}'::jsonb; end if;
    if exclusive_access then
      -- Never redirect a code already requested for another device.
      if live then return summary||'{"status":"busy_lock"}'::jsonb; end if;
      update orders set private_viewing_category=p_data->>'device_category',
        private_viewing_label=p_data->>'device_label' where id=target;
    else
      if o.bound_stream_device_type is not null and o.bound_stream_device_type is distinct from p_data->>'device_category' then
        return '{"status":"blocked_device_mismatch","code":"DEVICE_MISMATCH_FOR_RESET"}'::jsonb;
      end if;
      update orders set bound_stream_device_type=coalesce(bound_stream_device_type,p_data->>'device_category'),
        bound_stream_device_name=coalesce(bound_stream_device_name,p_data->>'device_label') where id=target;
    end if;
    insert into audit_logs(actor_type,action,entity_type,entity_id,metadata)
      values('customer','otp_device_verified','order',target,jsonb_build_object('category',p_data->>'device_category','label',p_data->>'device_label'));
    return summary||'{"status":"ok"}'::jsonb;
  end if;
  if p_action='cancel' then
    if s.status='waiting' and s.binding=o.device_bind_token_hash and s.consent_hash=proof->>'consent_text_hash'
      and s.started_at=(p_data->>'window_started_at')::timestamptz then
      update otp_sessions set status='cancelled',sealed=null,expires_at=t where account_id=p_account and order_id=target;
      return summary||'{"status":"ready_primary"}'::jsonb;
    end if;
    p_action:='poll';
  end if;
  if p_action in ('request','poll') and live and reader.order_id<>target
    and (p_action='request' or s.status is null or s.status in ('expired','cancelled','blocked_browser','blocked','blocked_device_mismatch','blocked_country')) then
    return summary||jsonb_build_object('status','busy_lock','retry_after_seconds',
      greatest(1,ceil(extract(epoch from (case when reader.status in ('waiting','revealed') then reader.expires_at else reader.reveal_expires_at end)-t))));
  end if;
  if p_action='request' then
    if o.bound_stream_device_type is null then return '{"status":"locked"}'::jsonb; end if;
    if live and s.order_id=target and s.status='waiting' then return summary||jsonb_build_object('status','waiting','expires_at',s.expires_at,'seconds',ceil(extract(epoch from s.expires_at-t))); end if;
    if s.order_id=target and s.status in ('approved','allowed_with_note','revealed') and s.sealed is not null and s.reveal_expires_at>t then
      update otp_sessions set revealed_at=coalesce(revealed_at,t),status='revealed' where account_id=p_account and order_id=target;
      return summary||jsonb_build_object('status','revealed','sealed',s.sealed,'reported_device_os',s.device,'reported_location',s.location,'reveal_expires_at',s.reveal_expires_at);
    end if;
    if live then return summary||jsonb_build_object('status','busy_lock','retry_after_seconds',ceil(extract(epoch from s.expires_at-t))); end if;
    if not exclusive_access and o.primary_login_used and o.reset_login_used then return summary||'{"status":"login_confirmed_final"}'::jsonb; end if;
    if not exclusive_access and o.primary_login_used then
      if p_data->>'reset_confirmed' is distinct from 'true' then return summary||'{"status":"reset_confirmation_required"}'::jsonb; end if;
      if o.verified_device_fingerprint is distinct from coalesce(o.locked_device_fingerprint_hash,o.device_bind_token_hash)
        or o.verified_device_os_family is distinct from coalesce(o.bound_stream_device_type::text,o.verified_device_os_family) then
        insert into audit_logs(actor_type,action,entity_type,entity_id,metadata) values('system','reset_device_mismatch','order',target,jsonb_build_object('account_id',p_account));
        return '{"status":"blocked_device_mismatch","code":"DEVICE_MISMATCH_FOR_RESET"}'::jsonb;
      end if;
    end if;
    if o.empty_window_day=t::date and o.empty_window_retries>=2 then return summary||'{"status":"expired_cooldown"}'::jsonb; end if;
    window_seconds:=case when not exclusive_access and o.primary_login_used then 300 else 180 end;
    update orders set otp_requested_at=t where id=target;
    insert into otp_sessions(account_id,order_id,binding,consent_hash,started_at,expires_at,status)
      values(p_account,target,o.device_bind_token_hash,proof->>'consent_text_hash',t,t+make_interval(secs=>window_seconds),'waiting')
      on conflict(account_id,order_id) do update set order_id=target,binding=excluded.binding,consent_hash=excluded.consent_hash,
        started_at=t,expires_at=excluded.expires_at,status='waiting',code_received_at=null,code_imap_uid=null,sealed=null,revealed_at=null,reveal_expires_at=null,device=null,location=null;
    return summary||jsonb_build_object('status','waiting','seconds',window_seconds,'window_started_at',t,'expires_at',t+make_interval(secs=>window_seconds));
  end if;
  if p_action<>'poll' then return summary||'{"status":"ready_primary"}'::jsonb; end if;
  if o.primary_login_used and (s.order_id is null or (s.status='login_confirmed' and s.binding=o.device_bind_token_hash)) then
    return summary||jsonb_build_object('status',case when exclusive_access then 'login_confirmed_private' when o.reset_login_used then 'login_confirmed_final' else 'login_confirmed_reset_available' end,
      'reported_device_os',o.verified_crunchyroll_client,'reported_location',o.otp_confirmed_location);
  end if;
  if o.empty_window_day=t::date and o.empty_window_retries>=2
    and (s.order_id is distinct from target or s.status='expired') then
    return summary||'{"status":"expired_cooldown"}'::jsonb;
  end if;
  if s.order_id is distinct from target or s.binding is distinct from o.device_bind_token_hash
    or s.consent_hash is distinct from (proof->>'consent_text_hash') then return summary||'{"status":"ready_primary"}'::jsonb; end if;
  if s.status='cancelled' then return summary||'{"status":"ready_primary"}'::jsonb; end if;
  if s.status in ('blocked_device_mismatch','blocked_country','device_mismatch_otp') then
    return summary||jsonb_build_object('status',s.status);
  end if;
  if s.status='blocked_browser' then
    return summary||jsonb_build_object('status','blocked_browser','notice_only',s.device is null);
  end if;
  if s.status='expired' then
    return summary||jsonb_build_object('status',case when o.empty_window_day=t::date then 'expired_retryable' else 'ready_primary' end);
  end if;
  if s.status in ('approved','allowed_with_note','revealed') and s.sealed is not null and s.reveal_expires_at>t then
    update otp_sessions set revealed_at=coalesce(revealed_at,t),status='revealed' where account_id=p_account and order_id=target;
    payload:=s.sealed;
  end if;
  return summary||jsonb_build_object('status',case when payload is not null then 'revealed' else s.status end,'sealed',payload,'seconds',ceil(extract(epoch from s.expires_at-t)),
    'expires_at',s.expires_at,'reveal_expires_at',s.reveal_expires_at,
    'reported_device_os',s.device,'reported_location',s.location);
end $$;
$definition$;
begin
  if to_regprocedure('public.otp_gate_core(text,uuid,uuid,jsonb)') is not null then
    ddl:=replace(ddl,'function public.otp_gate(','function public.otp_gate_core(');
    wrapper:=pg_get_functiondef('public.correlated_otp_gate(text,uuid,uuid,jsonb)'::regprocedure);
    if position('if o.device_locked_at is not null then' in wrapper)>0 then
      execute replace(wrapper,'if o.device_locked_at is not null then','if o.device_locked_at is not null and a.account_mode is distinct from ''private'' then');
    elsif position('a.account_mode is distinct from ''private''' in wrapper)=0 then raise exception 'Unknown device wrapper'; end if;
    wrapper:=pg_get_functiondef('public.otp_gate(text,uuid,uuid,jsonb)'::regprocedure);
    if position('-- Private viewing retains session evidence' in wrapper)=0 then
      if position('if o.primary_login_used then' in wrapper)=0 then raise exception 'Unknown login wrapper'; end if;
      execute replace(wrapper,'if o.primary_login_used then',$branch$-- Private viewing retains session evidence and portal binding.
   if exists(select from public.email_accounts where id=p_account and account_mode='private') then
     return public.correlated_otp_gate(p_action,p_account,p_order,p_data);
   end if;
   if o.primary_login_used then$branch$);
    end if;
  end if;
  execute ddl;
end $install$;
commit;
