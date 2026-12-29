begin;
alter table orders add column login_grant_until timestamptz, add column login_grant_account uuid,
 add column login_grant_used_at timestamptz, add column login_grant_binding text;

create function manage_login_attempt(oid uuid,actor text,operation text,reason text,logout_at timestamptz default null)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare o orders%rowtype; account uuid; t timestamptz:=clock_timestamp();
begin
 select email_account_id into account from account_assignments where order_id=oid and released_at is null and status not in ('expired','revoked');
 perform 1 from email_accounts where id=account for update;
 select * into o from orders where id=oid for update;
 if account is null or o.service_type is distinct from 'crunchyroll' or not o.primary_login_used or o.otp_confirmed_at is null
    or o.device_bind_token_hash is null or not exists(select from account_assignments where order_id=oid and email_account_id=account and released_at is null)
    or length(coalesce(trim(reason),'')) not between 6 and 250 or coalesce(actor,'')='' then return '{"status":"ineligible"}'; end if;
 if operation='manual_logout' then
   if logout_at>t or logout_at<o.otp_confirmed_at then return '{"status":"invalid_time"}'; end if;
   if exists(select from audit_logs where entity_id=oid and action='manual_logout' and created_at>=o.otp_confirmed_at) then return '{"status":"already_recorded"}'; end if;
 elsif operation='grant_login' then
   if o.vault_frozen or o.expires_at<=t or o.payment_status is distinct from 'paid'
      or o.status in ('suspended_security','expired','cancelled','failed','suspended')
      or o.login_grant_until>t or o.login_grant_used_at>=o.otp_confirmed_at
      or exists(select from otp_sessions where order_id=oid and status in ('waiting','approved','revealed','allowed_with_note') and expires_at>t)
      then return '{"status":"unavailable"}'; end if;
   update orders set login_grant_until=t+interval '24 hours',login_grant_account=account,login_grant_binding=o.device_bind_token_hash,
     login_grant_used_at=null,reset_login_used=false,empty_window_retries=0 where id=oid;
 else return '{"status":"invalid"}'; end if;
 insert into audit_logs(actor_type,action,entity_type,entity_id,metadata)
 values('admin',operation,'order',oid,jsonb_build_object('admin',actor,'reason',reason,'checked_at',t,
 'logout_at',case when operation='manual_logout' then logout_at end,'login_at',o.otp_confirmed_at));
 return '{"status":"ok"}';
end $$;
revoke all on function manage_login_attempt(uuid,text,text,text,timestamptz) from public,anon,authenticated;
grant execute on function manage_login_attempt(uuid,text,text,text,timestamptz) to service_role;

alter function otp_gate(text,uuid,uuid,jsonb) rename to correlated_otp_gate;
revoke all on function correlated_otp_gate(text,uuid,uuid,jsonb) from public,anon,authenticated,service_role;
create function otp_gate(p_action text,p_account uuid,p_order uuid,p_data jsonb)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare o orders%rowtype; r jsonb; authorized boolean; active_window boolean;
begin
 if p_action='exceptional_reset' and exists(select from orders where id=p_order and primary_login_used) then
   return '{"status":"locked"}';
 end if;
 if p_action in ('poll','request','cancel') then
   perform 1 from email_accounts where id=p_account for update;
   select * into o from orders where id=p_order for update;
   p_data:=p_data-'reset_confirmed';
   if o.primary_login_used and (p_data->>'binding' is distinct from o.device_bind_token_hash or o.device_bind_token_hash is null
     or not exists(select from account_assignments where order_id=p_order and email_account_id=p_account and released_at is null))
     then return '{"status":"locked"}'; end if;
   if o.primary_login_used then
     authorized:=coalesce(o.login_grant_until>clock_timestamp() and o.login_grant_account=p_account and o.login_grant_used_at is null
       and o.login_grant_binding=o.device_bind_token_hash,false);
     select exists(select from otp_sessions where account_id=p_account and order_id=p_order and binding=o.device_bind_token_hash
       and started_at>=o.login_grant_used_at and status in ('waiting','approved','allowed_with_note','revealed')) into active_window;
     if authorized and p_action='request' then
       p_data:=p_data||'{"reset_confirmed":true}'::jsonb;
     elsif not authorized then
       p_action:='poll';
     end if;
   end if;
 end if;
 r:=correlated_otp_gate(p_action,p_account,p_order,p_data);
 if not coalesce(o.primary_login_used,false) or r->>'status' in ('locked','missing','inactive','consent_required','frozen','unavailable') then return r; end if;
 if authorized and p_action='request' and r->>'status'='waiting' then
   update orders set login_grant_used_at=s.started_at,login_grant_until=null from otp_sessions s
     where orders.id=p_order and s.account_id=p_account and s.order_id=p_order;
   insert into audit_logs(actor_type,action,entity_type,entity_id,metadata)
     values('system','login_grant_consumed','order',p_order,jsonb_build_object('account_id',p_account));
   return r;
 end if;
 if authorized and p_action='poll' and r->>'status' in ('login_confirmed_reset_available','login_confirmed_final','ready_primary','expired_retryable','blocked_device_mismatch','blocked_country','blocked_browser')
 then return '{"status":"ready_primary"}'; end if;
 if not authorized and (not active_window or r->>'status' in ('expired_retryable','ready_primary','expired_cooldown','login_confirmed_reset_available','login_confirmed_final')) then
   return jsonb_build_object('status','login_confirmed','primary_login_used',true,'confirmed_at',o.otp_confirmed_at,'reported_location',o.otp_confirmed_location,
     'verified_crunchyroll_client',o.verified_crunchyroll_client,'reported_device_os',coalesce(
       (select metadata->>'reported_device_os' from audit_logs where action='login_confirmed' and entity_id=p_order order by created_at desc,id desc limit 1),
       o.verified_crunchyroll_client));
 end if;
 return r;
end $$;
revoke all on function otp_gate(text,uuid,uuid,jsonb) from public,anon,authenticated;
grant execute on function otp_gate(text,uuid,uuid,jsonb) to service_role;
revoke all on function submit_proof_reset(uuid,text,text,text,text,text,text,bit,text) from public,anon,authenticated,service_role;
do $$ begin
 if to_regprocedure('public.submit_otp_reset_request(uuid,text,text,text,text,text,text)') is not null then
   revoke all on function submit_otp_reset_request(uuid,text,text,text,text,text,text),resolve_otp_reset_request(uuid,boolean,text) from public,anon,authenticated,service_role;
 end if;
end $$;
commit;
