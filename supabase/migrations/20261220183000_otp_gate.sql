begin;
alter table public.orders
  add column browser_strikes integer not null default 0,
  add column vault_frozen boolean not null default false,
  add column warranty_voided boolean not null default false,
  add column otp_reason text,
  add column otp_used integer not null default 0,
  add column otp_requested_at timestamptz,
  add column primary_login_used boolean not null default false,
  add column reset_login_used boolean not null default false,
  add column empty_window_retries integer not null default 0,
  add column empty_window_day date,
  add column verified_device_fingerprint text,
  add column verified_device_os_family text,
  add column verified_crunchyroll_client text,
  add column verified_country text,
  add column otp_confirmed_at timestamptz,
  add column otp_confirmed_location text;
alter table public.email_accounts add column auth_mode text check(auth_mode in ('otp','password'));
create table public.otp_policy (
  account_mode text primary key check(account_mode in ('shared','private')),
  allow_browser_login boolean not null,
  quota integer not null default 3 check(quota between 1 and 100)
);
insert into public.otp_policy values ('shared',false,3),('private',true,3);
create table public.otp_sessions (
  account_id uuid primary key references public.email_accounts(id) on delete cascade,
  order_id uuid references public.orders(id) on delete cascade,
  binding text, consent_hash text, started_at timestamptz, expires_at timestamptz,
  status text, sealed jsonb, revealed_at timestamptz,
  device text, location text, reveal_expires_at timestamptz
);
create table public.otp_receipts(message_id text primary key, received_at timestamptz default now());
alter table public.otp_policy enable row level security;
alter table public.otp_sessions enable row level security;
alter table public.otp_receipts enable row level security;
revoke all on public.otp_policy,public.otp_sessions,public.otp_receipts from public,anon,authenticated;
grant select,update on public.otp_policy to service_role;
grant select,insert,update,delete on public.otp_sessions,public.otp_receipts to service_role;

create index otp_consent_history on public.audit_logs(entity_id,created_at desc)
  where action='crunchyroll_vault_consent';
create function public.purge_expired_otp() returns void language sql security definer set search_path=public,pg_temp as $$
  delete from otp_sessions where expires_at<=now();
  delete from otp_receipts where received_at<now()-interval '30 days';
$$;
revoke all on function public.purge_expired_otp() from public,anon,authenticated;
grant execute on function public.purge_expired_otp() to service_role;

create function public.otp_gate(p_action text,p_account uuid,p_order uuid,p_data jsonb)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare
  a email_accounts; o orders; s otp_sessions; policy otp_policy;
  t timestamptz; arrived timestamptz; live boolean; danger boolean; reset_mode boolean;
  event text; evidence jsonb; proof jsonb; summary jsonb; blocked boolean; payload jsonb;
  candidates uuid[]; target uuid:=p_order; delay integer; family text;
begin
  select * into a from email_accounts where id=p_account for update;
  if not found or a.service_type<>'crunchyroll' then return '{"status":"missing"}'; end if;
  select * into strict policy from otp_policy where account_mode=coalesce(a.account_mode::text,'shared') for share;
  select * into s from otp_sessions where account_id=p_account;
  t:=clock_timestamp();
  if s.expires_at<=t and s.status='waiting' then
    update otp_sessions set status='expired' where account_id=p_account;
    update orders set empty_window_retries=case when empty_window_day=t::date then empty_window_retries+1 else 1 end,
      empty_window_day=t::date where id=s.order_id;
    s.status:='expired';
  end if;
  if s.reveal_expires_at<=t and s.sealed is not null then
    update otp_sessions set sealed=null where account_id=p_account;
    s.sealed:=null;
  end if;
  live:=coalesce(s.expires_at>t and s.status in ('waiting','approved','allowed_with_note','revealed'),false);
  if p_action='mail' then
    arrived:=(p_data->>'received_at')::timestamptz;
    insert into otp_receipts(message_id) values (p_data->>'message_id') on conflict do nothing;
    if not found then return '{"status":"duplicate"}'; end if;
    evidence:=(p_data - 'sealed' - 'browser' - 'family' - 'country')||jsonb_build_object('account_email',a.mailbox_alias);
    danger:=p_data->>'kind'='forbidden_account_action';
    if s.order_id is not null and p_data->>'kind'='login_confirmed' and arrived between s.started_at and t
      and arrived>=t-interval '10 minutes' and s.status in ('approved','allowed_with_note','revealed') then
      target:=s.order_id;
    elsif live and arrived between s.started_at and least(t,s.expires_at) and (danger or s.status='waiting') then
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
  if o.vault_frozen then return jsonb_build_object('status','frozen','reason',o.otp_reason); end if;
  summary:=jsonb_build_object('remaining',greatest(0,policy.quota-o.otp_used),'quota',policy.quota,
    'browser_strikes',o.browser_strikes,'allow_browser_login',policy.allow_browser_login,
    'primary_login_used',o.primary_login_used,'reset_login_used',o.reset_login_used,
    'empty_window_retries',case when o.empty_window_day=t::date then o.empty_window_retries else 0 end,
    'server_now',t,'confirmed_at',o.otp_confirmed_at,'reported_location',o.otp_confirmed_location,
    'verified_crunchyroll_client',o.verified_crunchyroll_client);
  if p_action='mail' then
    if p_data->>'kind'='login_confirmed' then
      if s.order_id is distinct from target or s.status not in ('approved','allowed_with_note','revealed') then
        return summary||'{"status":"ignored_other"}'::jsonb;
      end if;
      update otp_sessions set sealed=null,status='login_confirmed',expires_at=t,reveal_expires_at=t where account_id=p_account and order_id=target;
      update orders set primary_login_used=true,
        verified_device_fingerprint=coalesce(verified_device_fingerprint,locked_device_fingerprint_hash,device_bind_token_hash),
        verified_device_os_family=coalesce(verified_device_os_family,coalesce(bound_stream_device_type::text,p_data->>'family')),
        verified_crunchyroll_client=coalesce(verified_crunchyroll_client,p_data->>'reported_device_os'),
        verified_country=coalesce(verified_country,p_data->>'country'),
        otp_confirmed_at=t,otp_confirmed_location=p_data->>'reported_location' where id=target;
      insert into audit_logs(actor_type,action,entity_type,entity_id,metadata)
        values('system','login_confirmed','order',target,evidence);
      return '{"status":"login_confirmed"}'::jsonb;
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
    if o.primary_login_used and (p_data->>'reported_device_os' is distinct from o.verified_crunchyroll_client
      or (p_data->>'family') is distinct from o.verified_device_os_family
      or (p_data->>'country') is distinct from o.verified_country) and not danger then event:='device_mismatch_otp'; end if;
    blocked:=danger or (event='browser_login_attempt' and o.browser_strikes>=2);
    select metadata into proof from audit_logs where entity_id=target and action='crunchyroll_vault_consent'
      and metadata->>'account_id'=p_account::text and created_at<=arrived order by created_at desc limit 1;
    evidence:=evidence||jsonb_build_object('browser_strikes',o.browser_strikes,'consent_ip',proof->>'consent_ip',
      'device_fingerprint',proof->>'device_fingerprint','classification',case when blocked then 'مخالف موثّق' end);
    update orders set browser_strikes=o.browser_strikes,vault_frozen=blocked,
      reset_login_used=reset_login_used or blocked or (o.primary_login_used and event in ('approved','allowed_with_note')),
      otp_used=otp_used+case when event in ('approved','allowed_with_note','browser_login_attempt') then 1 else 0 end,
      warranty_voided=warranty_voided or blocked, has_warranty=has_warranty and not blocked,
      otp_reason=case when blocked then event end where id=target;
    update otp_sessions set status=case when event='browser_login_attempt' then 'blocked_browser' else event end,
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
    return jsonb_build_object('status',event);
  end if;
  if (p_data->>'binding') is distinct from o.device_bind_token_hash or o.device_bind_token_hash is null
    or (p_data->>'allow_browser_login')::boolean is distinct from policy.allow_browser_login then return '{"status":"consent_required"}'; end if;
  if p_action='consent' then
    insert into audit_logs(actor_type,action,entity_type,entity_id,metadata)
      values('customer','crunchyroll_vault_consent','order',target,(p_data-'binding')||jsonb_build_object('account_id',p_account,'consent_accepted_at',t));
  end if;
  select metadata into proof from audit_logs where entity_id=target and action='crunchyroll_vault_consent'
    and metadata->>'account_id'=p_account::text and metadata->>'device_binding_hash'=o.device_bind_token_hash
    and metadata->>'consent_text_hash'=p_data->>'consent_text_hash' and metadata->>'consent_version'=p_data->>'consent_version'
    and created_at>t-interval '10 minutes' order by created_at desc limit 1;
  if proof is null then return '{"status":"consent_required"}'; end if;
  if p_action='consent' then return summary||'{"status":"ok"}'::jsonb; end if;
  if p_action='verify_device' then
    if p_data->>'device_category' not in ('tv','apple','android','windows','linux','chromeos','console')
      or length(coalesce(p_data->>'device_label','')) not between 2 and 100 then return '{"status":"locked"}'::jsonb; end if;
    if o.bound_stream_device_type is not null and o.bound_stream_device_type is distinct from p_data->>'device_category' then
      return '{"status":"blocked_device_mismatch","code":"DEVICE_MISMATCH_FOR_RESET"}'::jsonb;
    end if;
    update orders set bound_stream_device_type=coalesce(bound_stream_device_type,p_data->>'device_category'),
      bound_stream_device_name=coalesce(bound_stream_device_name,p_data->>'device_label') where id=target;
    insert into audit_logs(actor_type,action,entity_type,entity_id,metadata)
      values('customer','otp_device_verified','order',target,jsonb_build_object('category',p_data->>'device_category','label',p_data->>'device_label'));
    return summary||'{"status":"ok"}'::jsonb;
  end if;
  if p_action='request' then
    if o.bound_stream_device_type is null then return '{"status":"locked"}'::jsonb; end if;
    if live and s.order_id=target and s.status='waiting' then return summary||jsonb_build_object('status','waiting','expires_at',s.expires_at,'seconds',ceil(extract(epoch from s.expires_at-t))); end if;
    if s.order_id=target and s.status in ('approved','allowed_with_note','revealed') and s.sealed is not null and s.reveal_expires_at>t then
      return summary||jsonb_build_object('status','revealed','sealed',s.sealed,'reported_device_os',s.device,'reported_location',s.location,'reveal_expires_at',s.reveal_expires_at);
    end if;
    if live then return summary||jsonb_build_object('status','busy_lock','retry_after_seconds',ceil(extract(epoch from s.expires_at-t))); end if;
    if o.primary_login_used and o.reset_login_used then return summary||'{"status":"login_confirmed_final"}'::jsonb; end if;
    if o.primary_login_used then
      if p_data->>'reset_confirmed' is distinct from 'true' then return summary||'{"status":"reset_confirmation_required"}'::jsonb; end if;
      if o.verified_device_fingerprint is distinct from coalesce(o.locked_device_fingerprint_hash,o.device_bind_token_hash)
        or o.verified_device_os_family is distinct from coalesce(o.bound_stream_device_type::text,o.verified_device_os_family) then
        insert into audit_logs(actor_type,action,entity_type,entity_id,metadata) values('system','reset_device_mismatch','order',target,jsonb_build_object('account_id',p_account));
        return '{"status":"blocked_device_mismatch","code":"DEVICE_MISMATCH_FOR_RESET"}'::jsonb;
      end if;
    end if;
    if o.empty_window_day=t::date and o.empty_window_retries>=3 then return summary||'{"status":"expired_cooldown"}'::jsonb; end if;
    update orders set otp_requested_at=t where id=target;
    insert into otp_sessions(account_id,order_id,binding,consent_hash,started_at,expires_at,status)
      values(p_account,target,o.device_bind_token_hash,proof->>'consent_text_hash',t,t+interval '300 seconds','waiting')
      on conflict(account_id) do update set order_id=target,binding=excluded.binding,consent_hash=excluded.consent_hash,
        started_at=t,expires_at=excluded.expires_at,status='waiting',sealed=null,revealed_at=null,reveal_expires_at=null,device=null,location=null;
    return summary||jsonb_build_object('status','waiting','seconds',300,'expires_at',t+interval '300 seconds');
  end if;
  if p_action<>'poll' then return summary||'{"status":"ready_primary"}'::jsonb; end if;
  if s.order_id is distinct from target or s.binding is distinct from o.device_bind_token_hash
    or s.consent_hash is distinct from (proof->>'consent_text_hash') then return summary||'{"status":"ready_primary"}'::jsonb; end if;
  if s.status='login_confirmed' then return summary||jsonb_build_object('status',case when o.reset_login_used then 'login_confirmed_final' else 'login_confirmed_reset_available' end,
    'reported_device_os',o.verified_crunchyroll_client,'reported_location',o.otp_confirmed_location); end if;
  if s.status in ('waiting','expired') and s.expires_at<=t then return summary||jsonb_build_object('status',case when o.empty_window_retries>=3 then 'expired_cooldown' else 'expired_retryable' end); end if;
  if s.status in ('approved','allowed_with_note','revealed') and s.sealed is not null and s.reveal_expires_at>t then
    update otp_sessions set revealed_at=coalesce(revealed_at,t),status='revealed' where account_id=p_account;
    payload:=s.sealed;
  end if;
  return summary||jsonb_build_object('status',case when payload is not null then 'revealed' else s.status end,'sealed',payload,'seconds',ceil(extract(epoch from s.expires_at-t)),
    'expires_at',s.expires_at,'reveal_expires_at',s.reveal_expires_at,
    'reported_device_os',s.device,'reported_location',s.location);
end $$;
revoke all on function public.otp_gate(text,uuid,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.otp_gate(text,uuid,uuid,jsonb) to service_role;
commit;
