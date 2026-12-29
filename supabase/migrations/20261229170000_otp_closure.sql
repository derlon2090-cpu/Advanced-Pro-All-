begin;
-- The old imap_last_checked_at is a throttle acquired BEFORE a scan, even on failure.
alter table public.email_accounts add column imap_last_success_at timestamptz;
alter table public.device_access_events
 add column if not exists browser_dna_hash text,
 add column vault_opened_at timestamptz, add column declaration_locked_at timestamptz,
 add column vault_event_id uuid, add column declaration_event_id uuid,
 add column otp_received_at timestamptz, add column otp_delivered_at timestamptz,
 add column otp_expires_at timestamptz, add column imap_last_checked_at timestamptz,
 add column closed_at timestamptz, add column closure_status text;

-- Preserve the original display deadline even if a MATCH invalidates the OTP early.
create function public.capture_otp_delivery() returns trigger language plpgsql set search_path=public,pg_temp as $$
begin
 if new.code_received_at is not null and new.status in ('approved','allowed_with_note','revealed') then
   update device_access_events set otp_received_at=new.code_received_at,
     otp_delivered_at=case
       when new.code_received_at=otp_received_at and otp_delivered_at is not null then otp_delivered_at
       when new.revealed_at>=new.code_received_at then new.revealed_at
       when new.status='revealed' and new.code_received_at=old.code_received_at and new.sealed is not null
         then clock_timestamp() end,
     otp_expires_at=new.reveal_expires_at
    where order_id=new.order_id and account_id=new.account_id and decision='session_intent'
      and session_intent_at=new.started_at and closed_at is null;
 end if;
 return new;
end $$;
create trigger capture_otp_delivery after update of code_received_at,revealed_at on public.otp_sessions
 for each row execute function public.capture_otp_delivery();

alter function public.otp_gate(text,uuid,uuid,jsonb) rename to granted_otp_gate;
revoke all on function public.granted_otp_gate(text,uuid,uuid,jsonb) from public,anon,authenticated,service_role;
create function public.otp_gate(p_action text,p_account uuid,p_order uuid,p_data jsonb)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare
 a email_accounts%rowtype; o orders%rowtype; d device_access_events%rowtype; s otp_sessions%rowtype;
 r jsonb; stamp timestamptz; proof text:=p_data->>'session_proof_hash'; granted boolean;
 vault uuid; declaration uuid; assigned timestamptz; conflict_found boolean;
begin
 if p_action not in ('request','poll','status','consent','verify_device','cancel','exceptional_reset') then
   r:=granted_otp_gate(p_action,p_account,p_order,p_data);
   if p_action='mail' and r->>'status'='login_confirmed' then
     update device_access_events e set closed_at=ord.otp_confirmed_at,closure_status='MATCH',
       imap_last_checked_at=acc.imap_last_success_at
     from orders ord,email_accounts acc,otp_sessions sess
     where ord.id=(r->>'order_id')::uuid and ord.proof_verdict='MATCH' and e.verdict='MATCH'
       and e.order_id=ord.id and e.account_id=p_account and acc.id=p_account
       and sess.order_id=ord.id and sess.account_id=p_account and e.session_intent_at=sess.started_at
       and e.decision='session_intent' and e.closed_at is null;
   end if;
   return r;
 end if;
 -- Same lock order as mail ingestion and the one-use 24h owner grant.
 select * into a from email_accounts where id=p_account for update;
 select * into o from orders where id=p_order for update;
 select assigned_at into assigned from account_assignments where order_id=p_order and email_account_id=p_account
   and released_at is null and status not in ('expired','revoked') and coalesce(customer_expires_at,o.expires_at)>clock_timestamp();
 stamp:=clock_timestamp();
 if p_action in ('consent','verify_device') then
   if coalesce(proof,'') !~ '^[a-f0-9]{64}$' then return '{"status":"locked"}'; end if;
   r:=granted_otp_gate(p_action,p_account,p_order,p_data);
   if r->>'status'='ok' then
     select device_locked_at into stamp from orders where id=p_order;
     insert into device_access_events(order_id,account_id,physical_core_hash,browser_dna_hash,session_proof_hash,
       decision,country_code,city_name,device_name,vault_opened_at,declaration_locked_at)
     values(p_order,p_account,coalesce(o.locked_device_fingerprint_hash,o.device_bind_token_hash),p_data->>'browser_ref',proof,
       case when p_action='consent' then 'vault_opened' else 'declaration_locked' end,
       p_data->>'country',p_data->>'city',case when p_action='consent' then p_data->>'observed_context' else p_data->>'device_label' end,
       case when p_action='consent' then clock_timestamp() end,case when p_action='verify_device' then stamp end);
   end if;
   return r;
 end if;
 select * into d from device_access_events where order_id=p_order and account_id=p_account
   and decision='session_intent' and session_intent_at>=assigned order by session_intent_at desc limit 1 for update;
 if p_action='exceptional_reset' then
   if d.otp_delivered_at is not null then return '{"status":"locked"}'; end if;
   return granted_otp_gate(p_action,p_account,p_order,p_data);
 end if;
 if assigned is null or o.device_bind_token_hash is null or o.device_bind_token_hash is distinct from p_data->>'binding'
   or o.payment_status is distinct from 'paid' or o.expires_at<=stamp or o.status in ('failed','suspended_security','cancelled','expired','suspended')
   or not a.is_active or a.archived_at is not null or a.operational_status='quarantined' or coalesce(a.integrity_status,'healthy')<>'healthy'
   then return '{"status":"inactive"}'; end if;
 if o.vault_frozen then return jsonb_build_object('status','frozen','reason',o.otp_reason); end if;
 granted:=coalesce(o.primary_login_used and o.login_grant_until>stamp and o.login_grant_account=p_account
   and o.login_grant_binding=o.device_bind_token_hash and o.login_grant_used_at is null,false);
 if not granted and (d.otp_delivered_at is not null or d.closure_status is not null) then
   if d.session_proof_hash is distinct from proof or proof is null then return '{"status":"locked"}'; end if;
   conflict_found:=o.proof_verdict='CONFLICT' or d.verdict='CONFLICT' or exists(
     select from audit_logs where entity_type='order' and entity_id=p_order and created_at>=d.session_intent_at
       and (action in ('otp_confirmation_mismatch','otp_resend_mismatch','forbidden_email_action')
         or (action='session_correlation' and metadata->>'verdict'='CONFLICT')));
   if conflict_found then return '{"status":"confirmation_conflict"}'; end if;
   if d.closure_status='code_confirmed_and_logged' then
     return jsonb_build_object('status',d.closure_status,'confirmed_at',d.closed_at);
   end if;
   if d.closure_status='MATCH' then
     return jsonb_build_object('status','login_confirmed','confirmed_at',d.closed_at,'reported_location',o.otp_confirmed_location,
       'reported_device_os',coalesce((select metadata->>'reported_device_os' from audit_logs where entity_id=p_order
        and action='login_confirmed' order by id desc limit 1),o.verified_crunchyroll_client));
   end if;
   if stamp>=d.otp_expires_at then
     select * into s from otp_sessions where account_id=p_account and order_id=p_order and started_at=d.session_intent_at;
     if a.health_checked_at is null or a.health_checked_at not between stamp-interval '375 minutes' and stamp
        or a.imap_last_success_at is null or a.imap_last_success_at<greatest(d.otp_expires_at,stamp-interval '90 seconds')
        or a.imap_last_success_at>stamp or coalesce(a.imap_fail_count,0)>0 or d.otp_expires_at<stamp-interval '24 hours'
        or s.binding is distinct from o.device_bind_token_hash or s.status not in ('revealed','login_confirmed')
        or d.decision_reason='concurrent_intent_collision' then return '{"status":"confirmation_pending"}'; end if;
     update otp_sessions set status='login_confirmed',sealed=null,expires_at=stamp where account_id=p_account and order_id=p_order;
     update orders set primary_login_used=true,otp_confirmed_at=stamp,proof_reason='code_confirmed_and_logged',
       verified_device_fingerprint=coalesce(verified_device_fingerprint,locked_device_fingerprint_hash,device_bind_token_hash),
       verified_device_os_family=coalesce(verified_device_os_family,bound_stream_device_type::text),
       verified_crunchyroll_client=coalesce(verified_crunchyroll_client,s.device),
       verified_country=coalesce(verified_country,registered_country_code) where id=p_order;
     update device_access_events set closed_at=stamp,closure_status='code_confirmed_and_logged',
       imap_last_checked_at=a.imap_last_success_at where id=d.id;
     insert into audit_logs(actor_type,action,entity_type,entity_id,metadata)
       values('system','code_confirmed_and_logged','order',p_order,jsonb_build_object('session_ref',d.id,
         'confirmed_at',stamp,'imap_last_checked_at',a.imap_last_success_at));
     return jsonb_build_object('status','code_confirmed_and_logged','confirmed_at',stamp);
   end if;
   if o.otp_confirmed_at>=d.session_intent_at then
     -- A provider notice may have been accepted but not correlated (UNVERIFIED).
     return '{"status":"confirmation_pending"}';
   end if;
   if p_action='status' then
     return jsonb_build_object('status','revealed','server_now',stamp,'otp_delivered_at',d.otp_delivered_at,'otp_expires_at',d.otp_expires_at);
   end if;
   p_action:='poll';
 end if;
 if p_action='status' then return '{"status":"locked"}'; end if;
 if p_action='request' and not granted and o.proof_verdict='CONFLICT' then return '{"status":"locked"}'; end if;
 if p_action='request' and coalesce(proof,'') !~ '^[a-f0-9]{64}$' then return '{"status":"locked"}'; end if;
 r:=granted_otp_gate(p_action,p_account,p_order,p_data);
 if r->>'status'='waiting' and p_action='request' then
   select id into declaration from device_access_events where order_id=p_order and account_id=p_account and session_proof_hash=proof
     and declaration_locked_at=o.device_locked_at and decision='declaration_locked' limit 1;
   select id into vault from device_access_events where order_id=p_order and account_id=p_account and session_proof_hash=proof
     and decision='vault_opened' and vault_opened_at>=assigned and vault_opened_at<=coalesce(o.device_locked_at,stamp)
     order by vault_opened_at desc limit 1;
   update device_access_events set vault_event_id=vault,declaration_event_id=declaration,declaration_locked_at=o.device_locked_at
     where order_id=p_order and account_id=p_account and decision='session_intent' and session_proof_hash=proof
       and session_intent_at=(r->>'window_started_at')::timestamptz;
 elsif r->>'status'='revealed' then
   select * into d from device_access_events where order_id=p_order and account_id=p_account and decision='session_intent'
     and session_intent_at=(r->>'window_started_at')::timestamptz;
   r:=r||jsonb_build_object('otp_delivered_at',d.otp_delivered_at,'otp_expires_at',d.otp_expires_at);
 end if;
 return r;
end $$;
revoke all on function public.otp_gate(text,uuid,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.otp_gate(text,uuid,uuid,jsonb) to service_role;
commit;
