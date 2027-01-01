begin;
set local lock_timeout='3s';

-- Survives session cleanup, cancellation, device changes and new assignments.
-- Only a reveal consumes the opportunity. Receipt, rejection and timeout do not.
alter table public.orders add column if not exists otp_last_delivery_at timestamptz;
update public.orders o set otp_last_delivery_at=d.delivered from (
  select order_id,max(delivered_at) delivered from (
    select order_id,otp_delivered_at delivered_at from public.device_access_events
      where otp_delivered_at is not null
    union all select order_id,revealed_at from public.otp_sessions where revealed_at is not null
  ) events group by order_id
) d where d.order_id=o.id and (o.otp_last_delivery_at is null or o.otp_last_delivery_at<d.delivered);

create or replace function public.remember_otp_reveal() returns trigger
language plpgsql set search_path=pg_catalog,public,pg_temp as $$
begin
  if new.status='revealed' and new.revealed_at is not null and old.revealed_at is distinct from new.revealed_at then
    update public.orders set otp_last_delivery_at=new.revealed_at
      where id=new.order_id and (otp_last_delivery_at is null or otp_last_delivery_at<new.revealed_at);
  end if;
  return new;
end $$;
drop trigger if exists remember_otp_reveal on public.otp_sessions;
create trigger remember_otp_reveal after update of revealed_at on public.otp_sessions
  for each row execute function public.remember_otp_reveal();

-- The same owner action works after a displayed code awaiting confirmation.
-- Leave the logout audit and confirmed-login checks intact.
do $mod$
declare
 def text:=pg_get_functiondef('public.manage_login_attempt(uuid,text,text,text,timestamptz)'::regprocedure);
begin
 if strpos(def,'o.otp_last_delivery_at')=0 then
   def:=replace(def,'or not o.primary_login_used or o.otp_confirmed_at is null',
     'or ((not o.primary_login_used or o.otp_confirmed_at is null) and
      (operation is distinct from ''grant_login'' or o.otp_last_delivery_at is null or
       o.proof_verdict=''CONFLICT'' or not exists (
         select 1 from device_access_events d where d.order_id=oid and d.account_id=account
           and d.decision=''session_intent'' and d.otp_delivered_at=o.otp_last_delivery_at
           and d.otp_expires_at<=t and d.verdict is distinct from ''CONFLICT''
           and d.decision_reason is distinct from ''concurrent_intent_collision'')))');
   def:=replace(def,'o.login_grant_used_at>=o.otp_confirmed_at',
     'o.login_grant_used_at>=greatest(o.otp_confirmed_at,o.otp_last_delivery_at)');
   if strpos(def,'d.otp_delivered_at=o.otp_last_delivery_at')=0 or strpos(def,'>=greatest(o.otp_confirmed_at,o.otp_last_delivery_at)')=0
     then raise exception 'Unrecognized owner grant'; end if;
   execute def;
 end if;
end $mod$;

-- Keep the installed binding, proof, conflict, consent, and quota checks.
do $mod$
declare
 def text:=pg_get_functiondef('public.otp_gate(text,uuid,uuid,jsonb)'::regprocedure);
 core text:=pg_get_functiondef('public.otp_gate_core(text,uuid,uuid,jsonb)'::regprocedure);
begin
 if strpos(def,'o.otp_last_delivery_at')=0 then
   def:=replace(def,'granted:=coalesce(o.primary_login_used and o.login_grant_until>stamp',
     'granted:=coalesce((o.primary_login_used or o.otp_last_delivery_at is not null) and o.login_grant_until>stamp');
   def:=replace(def,'if not granted and (d.otp_delivered_at is not null or d.closure_status is not null) then',
     $part$if not granted and o.otp_last_delivery_at is not null and not o.primary_login_used
       and d.otp_delivered_at is null and d.closure_status is null
       and not coalesce(o.login_grant_account=p_account and o.login_grant_binding=o.device_bind_token_hash
         and exists(select from otp_sessions g where g.account_id=p_account and g.order_id=p_order and g.started_at=d.session_intent_at and g.status in ('waiting','approved','allowed_with_note') and g.expires_at>stamp)
         and o.login_grant_used_at=d.session_intent_at and o.login_grant_used_at>o.otp_last_delivery_at,false)
       then return '{"status":"confirmation_pending"}'; end if;
     if granted and not o.primary_login_used and (o.proof_verdict='CONFLICT' or d.verdict='CONFLICT')
       then return '{"status":"confirmation_conflict"}'; end if;
     if granted and not o.primary_login_used and p_action='poll' and o.proof_verdict is distinct from 'CONFLICT'
       then return '{"status":"ready_primary"}'; end if;
     if not granted and (d.otp_delivered_at is not null or d.closure_status is not null) then$part$);
   def:=replace(def,'if r->>''status''=''waiting'' and p_action=''request'' then',
     $part$if r->>'status'='waiting' and p_action='request' then
       if granted and not o.primary_login_used then
         update orders set login_grant_used_at=sess.started_at,login_grant_until=null
         from otp_sessions sess where orders.id=p_order and sess.order_id=p_order and sess.account_id=p_account
           and sess.binding=o.device_bind_token_hash and sess.status='waiting' and sess.started_at>o.otp_last_delivery_at;
         if not found then raise exception 'Missing authorized window'; end if;
         insert into audit_logs(actor_type,action,entity_type,entity_id,metadata)
           values('system','login_grant_consumed','order',p_order,jsonb_build_object('account_id',p_account));
       end if;$part$);
   if strpos(def,'(o.primary_login_used or o.otp_last_delivery_at')=0 or strpos(def,'o.login_grant_used_at=d.session_intent_at')=0
      or strpos(def,'Missing authorized window')=0 then raise exception 'Unexpected OTP gate'; end if;
   execute def;
 end if;
 if strpos(core,'-- keep displayed OTP')=0 then
   core:=replace(core,'if not danger and s.status in (''approved'',''allowed_with_note'',''revealed'') then',
     $part$if not danger and s.status in ('approved','allowed_with_note','revealed') then
      -- keep displayed OTP
      if s.revealed_at is not null and event in ('approved','allowed_with_note')
        and s.device is not distinct from p_data->>'reported_device_os'
        and s.location is not distinct from p_data->>'reported_location' then
        return '{"status":"older_code"}'::jsonb;
      end if;$part$);
   if strpos(core,'-- keep displayed OTP')=0 then raise exception 'Unexpected OTP resend'; end if;
   execute core;
 end if;
end $mod$;

-- The row lock is shared by every function instance. Require a specific
-- live paid seat and its current binding, independently of seat capacity.
create or replace function public.claim_imap_sync_slot(p_account_id uuid,p_cooldown_seconds int default 12)
returns boolean language plpgsql security invoker set search_path=public,pg_temp as $$
declare stamp timestamptz; opened timestamptz; last_scan timestamptz; locked_until timestamptz; cooldown int;
begin
  select imap_last_checked_at,imap_sync_locked_until into last_scan,locked_until
    from email_accounts where id=p_account_id and service_type='crunchyroll'
      and is_active and archived_at is null and operational_status<>'quarantined'
      and coalesce(integrity_status,'healthy')='healthy'
      and imap_circuit_opened_at is null and coalesce(last_imap_error,'') not in ('auth_failed','decrypt_failed')
      and imap_app_password_enc is not null for update skip locked;
  if not found then return false; end if;
  stamp:=clock_timestamp();
  select s.started_at into opened from otp_sessions s
    join orders o on o.id=s.order_id
    join account_assignments x on x.order_id=o.id and x.email_account_id=s.account_id
    where s.account_id=p_account_id and s.status='waiting' and s.sealed is null
      and s.code_received_at is null and s.revealed_at is null
      and s.started_at<=stamp and s.expires_at>stamp and s.started_at>stamp-interval '120 seconds'
      and x.released_at is null and x.status not in ('revoked','expired')
      and coalesce(x.customer_expires_at,o.expires_at)>stamp and o.expires_at>stamp
      and o.payment_status='paid' and not o.vault_frozen and o.device_bind_token_hash=s.binding
      and o.status::text not in ('suspended','failed','suspended_security','cancelled','expired')
      and ((not o.primary_login_used and o.otp_last_delivery_at is null) or
        (o.login_grant_used_at=s.started_at and o.login_grant_binding=s.binding
         and o.login_grant_account=s.account_id and s.started_at>greatest(o.otp_last_delivery_at,o.otp_confirmed_at)))
      and not exists(select from device_access_events d where d.order_id=o.id and d.account_id=s.account_id
        and d.decision='session_intent' and d.session_intent_at=s.started_at
        and (d.otp_delivered_at is not null or d.closed_at is not null));
  if not found then return false; end if;
  cooldown:=case when stamp<opened+interval '30 seconds' then 9 else 15 end;
  if last_scan is not null and last_scan<opened then
    if last_scan>stamp-interval '5 seconds' then return false; end if;
  elsif locked_until>stamp or last_scan>stamp-make_interval(secs=>cooldown) then return false;
  end if;
  update email_accounts set imap_sync_locked_until=stamp+make_interval(secs=>cooldown),
    imap_last_checked_at=stamp where id=p_account_id;
  return found;
end $$;
revoke all on function public.claim_imap_sync_slot(uuid,int) from public,anon,authenticated;
grant execute on function public.claim_imap_sync_slot(uuid,int) to service_role;

-- Persist a hard failure once. Only the verified admin recovery path clears it.
create or replace function public.pause_failed_imap() returns trigger
language plpgsql set search_path=pg_catalog,public,pg_temp as $$
begin
  if new.service_type='crunchyroll' and new.last_imap_error in ('auth_failed','decrypt_failed')
    and old.imap_circuit_opened_at is null then
    new.imap_circuit_opened_at:=clock_timestamp();
    new.imap_fail_count:=greatest(coalesce(old.imap_fail_count,0)+1,new.imap_fail_count);
    if old.operational_status<>'quarantined' and coalesce(old.integrity_status,'healthy')='healthy' then
      new.operational_status:='quarantined';
      new.health_failure_reason:='imap_circuit_open:'||new.last_imap_error;
    end if;
    begin
      insert into public.admin_notifications(dedupe_key,category,severity,title,message,source,
        entity_type,entity_id,action_tab,action_ref_id,is_read,read_at,updated_at)
        values('imap-paused:'||new.id,'inventory','critical','توقف الاتصال التلقائي بالبريد',
          'تعذر التحقق من بيانات البريد. راجع الربط في المخزون قبل استئناف استقبال الرموز.',
          'imap-on-demand','email_account',new.id,'accounts',new.id::text,false,null,now())
        on conflict(dedupe_key) do update set is_read=false,read_at=null,updated_at=now();
    exception when others then
      -- A notification outage must never undo the circuit breaker.
      raise warning 'IMAP pause notification could not be stored';
    end;
  end if;
  return new;
end $$;
drop trigger if exists pause_failed_imap on public.email_accounts;
create trigger pause_failed_imap before update of last_imap_error on public.email_accounts
  for each row execute function public.pause_failed_imap();
update public.email_accounts set last_imap_error=last_imap_error
  where service_type='crunchyroll' and is_active and archived_at is null and imap_circuit_opened_at is null
    and last_imap_error in ('auth_failed','decrypt_failed');
commit;
