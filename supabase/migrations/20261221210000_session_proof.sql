begin;
create function proof_redact(value jsonb) returns jsonb language sql immutable as $$
 select case jsonb_typeof(value)
 when 'array' then coalesce((select jsonb_agg(proof_redact(v)) from jsonb_array_elements(value) a(v)), '[]'::jsonb)
 when 'object' then coalesce((select jsonb_object_agg(k,proof_redact(v)) from jsonb_each(value) a(k,v)
   where lower(k) not in ('totp_secret','imap_app_password_enc','hmac_key','hmac_secret','device_binding_secret',
     'lookup_ticket_secret','proof_p12_password','proof_p12_base64','session_proof_hash')), '{}'::jsonb)
 else value end
$$;
create function proof_clean_audit() returns trigger language plpgsql as $$
begin
 new.metadata:=proof_redact(new.metadata);
 return new;
end $$;
create trigger proof_clean_audit before insert or update of metadata on audit_logs for each row execute function proof_clean_audit();
alter table orders
 add column declared_device_category text, add column declared_device_raw text,
 add column declared_device_normalized text, add column device_locked_at timestamptz,
 add column risk_score integer not null default 0, add column risk_reasons jsonb not null default '[]',
 add column proof_verdict text not null default 'UNVERIFIED', add column proof_reason text default 'no_session_proof';
alter table device_access_events
 add column account_id uuid, add column session_intent_at timestamptz, add column session_proof_hash text,
 add column observed_family text, add column claimed_device_hint text, add column linked_event_id uuid,
 add column mail_received_at timestamptz, add column delta_seconds integer, add column verdict text, add column decision_reason text;
alter table mail_security_events
 add column linked_event_id uuid, add column mail_received_at timestamptz, add column delta_seconds integer,
 add column verdict text, add column decision_reason text;
alter table compensation_requests add column evidence_image_phash bit(64), add column evidence_nonce text;
create unique index proof_nonce_once on compensation_requests(evidence_nonce) where evidence_nonce is not null;
create index proof_intents on device_access_events(account_id,session_intent_at desc) where session_intent_at is not null;
create index proof_sha on compensation_requests(evidence_image_hash);
create index proof_recent_mail on mail_security_events(email_account_id,decision_reason,mail_received_at);
create function proof_risk(oid uuid, reason text, points integer) returns void language sql as $$
 update orders set risk_score=risk_score+points,risk_reasons=risk_reasons||jsonb_build_array(reason)
 where id=oid and not risk_reasons ? reason;
$$;
revoke all on function proof_risk(uuid,text,integer) from public,anon,authenticated;

create function proof_evidence() returns trigger language plpgsql as $$
declare why text; o orders%rowtype;
begin
 if new.evidence_image_hash is null then return new; end if;
 if new.ticket_category='compensation' then perform pg_advisory_xact_lock(hashtextextended(new.order_id::text,1)); end if;
 if new.ticket_category='compensation' and exists(select from compensation_requests where order_id=new.order_id and ticket_category='compensation' and status in ('submitted','approved')) then
   raise unique_violation using message='compensation_already_open';
 end if;
 if new.ticket_category='otp_device_reset' then
   new.evidence_image_phash:=nullif(current_setting('proof.phash',true),'')::bit(64);
   new.evidence_nonce:=nullif(current_setting('proof.nonce',true),'');
 end if;
 -- Serialize comparisons across accounts, including near matches with different SHA values.
 perform pg_advisory_xact_lock(79021357);
 select * into strict o from orders where id=new.order_id for update;
 if exists(select from compensation_requests where evidence_image_hash=new.evidence_image_hash and order_id<>new.order_id) then
   why:='duplicate_evidence';
 elsif exists(select from compensation_requests where order_id<>new.order_id and evidence_image_phash is not null
       and bit_count(evidence_image_phash # new.evidence_image_phash)<=8) then
   why:='similar_evidence_phash';
 end if;
 if exists(select from mail_security_events m join account_assignments a on a.email_account_id=m.email_account_id
    where a.order_id=o.id and a.released_at is null and m.decision_reason='unsolicited_confirmations'
    and m.mail_received_at>=a.assigned_at) then
    perform proof_risk(o.id,'unsolicited_confirmations',40);
 end if;
 new.review_mode:='manual_review';
 if why is not null then
   perform proof_risk(o.id,why,50);
   new.decision_reason:=why;
   update orders set proof_verdict='CONFLICT',proof_reason=why where id=o.id;
 end if;
 insert into audit_logs(actor_type,action,entity_type,entity_id,metadata)
 values('system','proof_evidence','order',o.id,jsonb_build_object('evidence_image_hash',new.evidence_image_hash,
   'verdict',case when why is null then o.proof_verdict else 'CONFLICT' end,'decision_reason',coalesce(why,o.proof_reason),
   'delta_seconds',null,'linked_event_id',null,'claimed_device_hint',null));
 return new;
end $$;
create trigger proof_evidence before insert on compensation_requests for each row execute function proof_evidence();

create function submit_proof_reset(p_order_id uuid,p_proof text,p_mime text,p_hash text,p_device text,p_os text,p_whatsapp text,
 p_phash bit(64),p_nonce text) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare result jsonb;
begin
 perform set_config('proof.phash',p_phash::text,true);
 perform set_config('proof.nonce',p_nonce,true);
 result:=submit_otp_reset_request(p_order_id,p_proof,p_mime,p_hash,p_device,p_os,p_whatsapp);
 return result;
end $$;
revoke all on function submit_proof_reset(uuid,text,text,text,text,text,text,bit,text) from public,anon,authenticated;
grant execute on function submit_proof_reset(uuid,text,text,text,text,text,text,bit,text) to service_role;

create function proof_unlock(oid uuid,unlock_reason text,actor text) returns void language plpgsql security definer set search_path=public,pg_temp as $$
begin
 if length(trim(coalesce(unlock_reason,''))) not between 12 and 250 then raise exception 'unlock_reason_required'; end if;
 update orders set declared_device_category=null,declared_device_raw=null,declared_device_normalized=null,device_locked_at=null,
 bound_stream_device_type=null,bound_stream_device_name=null,proof_verdict='UNVERIFIED',proof_reason='no_session_proof' where id=oid;
 update otp_sessions set status='cancelled',sealed=null,expires_at=now() where order_id=oid;
 update device_access_events set decision='cancelled_intent' where order_id=oid and decision='session_intent' and linked_event_id is null;
 insert into audit_logs(actor_type,action,entity_type,entity_id,metadata)
 values('admin','proof_unlock','order',oid,jsonb_build_object('unlock_reason',unlock_reason,'admin',actor));
end $$;
revoke all on function proof_unlock(uuid,text,text) from public,anon,authenticated;
grant execute on function proof_unlock(uuid,text,text) to service_role;

-- Preserve the existing gate's account lock, consent, country, quota and binding checks.
alter function otp_gate(text,uuid,uuid,jsonb) rename to otp_gate_core;
revoke all on function otp_gate_core(text,uuid,uuid,jsonb) from public,anon,authenticated,service_role;
create function otp_gate(p_action text,p_account uuid,p_order uuid,p_data jsonb)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare
 r jsonb; a email_accounts%rowtype; o orders%rowtype; d device_access_events%rowtype;
 stamp timestamptz; arrival timestamptz; mid uuid; seconds integer; overlaps_count integer;
 outcome text:='UNVERIFIED'; why text:='no_session_proof';
 span interval:=make_interval(secs=>least(300,greatest(10,coalesce((p_data->>'proof_window')::int,120))));
begin
 select * into a from email_accounts where id=p_account for update;
 if p_action='verify_device' then
   select * into o from orders where id=p_order for update;
   if o.device_locked_at is not null then return '{"status":"locked","decision_reason":"device_declaration_locked"}'; end if;
 end if;
 if p_action='mail' and p_data->>'kind'='login_confirmed' and (p_data->>'received_at')::timestamptz<clock_timestamp()-interval '5 minutes' then
   -- Delayed evidence may be recorded but must never consume a current login.
   insert into otp_receipts(message_id) values(p_data->>'message_id') on conflict do nothing;
   if not found then return '{"status":"duplicate"}'; end if;
   r:='{"status":"mail_sync_delayed"}';
 else
   r:=otp_gate_core(p_action,p_account,p_order,p_data);
 end if;
 if p_action='verify_device' and r->>'status'='ok' then
   update orders set declared_device_category=p_data->>'device_category',declared_device_raw=p_data->>'declared_device_raw',
     declared_device_normalized=p_data->>'device_label',device_locked_at=clock_timestamp() where id=p_order;
 elsif p_action='cancel' and r->>'status'='ready_primary' then
   update device_access_events set decision='cancelled_intent' where order_id=p_order and account_id=p_account
     and session_intent_at=(p_data->>'window_started_at')::timestamptz;
 elsif p_action='request' and r->>'status' in ('waiting','busy_lock') then
   select * into o from orders where id=p_order;
   if r->>'status'='waiting' then
     select started_at into stamp from otp_sessions where account_id=p_account and order_id=p_order;
   else
     -- Record competing requests without giving the second reader access to the code.
     stamp:=clock_timestamp();
   end if;
   if exists(select from device_access_events where order_id=p_order and account_id=p_account
       and (session_intent_at=stamp or (decision='busy_intent' and r->>'status'='busy_lock' and session_intent_at>stamp-span))) then return r; end if;
   insert into device_access_events(order_id,account_id,physical_core_hash,decision,session_intent_at,session_proof_hash,
     country_code,city_name,device_name,observed_family,claimed_device_hint,verdict,decision_reason)
   values(p_order,p_account,coalesce(o.locked_device_fingerprint_hash,o.device_bind_token_hash,'unknown'),
     case when r->>'status'='waiting' then 'session_intent' else 'busy_intent' end,stamp,p_data->>'session_proof_hash',
     p_data->>'country',p_data->>'city',p_data->>'observed_context',p_data->>'observed_family',
     p_data->>'claimed_device_hint',outcome,why);
   update orders set proof_verdict=outcome,proof_reason=why where id=p_order;
   if o.declared_device_category is not null and p_data->>'observed_family' not in ('other',o.declared_device_category) then
     perform proof_risk(p_order,'CATEGORY_MISMATCH',35);
   end if;
 elsif p_action='mail' and p_data->>'kind'='login_confirmed' and r->>'status'<>'duplicate' then
   arrival:=(p_data->>'received_at')::timestamptz;
   select count(distinct order_id) into overlaps_count from device_access_events
    where account_id=p_account and decision in ('session_intent','busy_intent')
      and linked_event_id is null and session_intent_at between arrival-span and arrival;
   select * into d from device_access_events where account_id=p_account and decision='session_intent'
     and session_intent_at<=arrival and session_intent_at>=arrival-interval '10 minutes'
     and (r->>'order_id' is null or order_id=(r->>'order_id')::uuid)
     order by session_intent_at desc limit 1 for update;
   select * into o from orders where id=d.order_id for update;
   seconds:=floor(extract(epoch from arrival-d.session_intent_at));
   if overlaps_count>1 then why:='concurrent_intent_collision';
   elsif a.health_checked_at is null or a.health_checked_at<clock_timestamp()-interval '6 hours 15 minutes'
       or coalesce(a.imap_fail_count,0)>0 or clock_timestamp()-arrival>span or arrival>clock_timestamp() then why:='mail_sync_delayed';
   elsif d.id is null or d.linked_event_id is not null or arrival>d.session_intent_at+span then
     outcome:='CONFLICT'; why:='unsolicited_confirmations';
   elsif r->>'status'='otp_confirmation_mismatch' or d.physical_core_hash is distinct from coalesce(o.locked_device_fingerprint_hash,o.device_bind_token_hash)
     or (d.observed_family is not null and d.observed_family<>'other' and d.observed_family<>p_data->>'family')
     or o.declared_device_category<>p_data->>'family'
     or exists(select from device_access_events where order_id=d.order_id and occurred_at>=d.session_intent_at
           and (decision like 'blocked_%' or decision='device_mismatch_blocked')) then
     outcome:='CONFLICT'; why:='tier_conflict';
   elsif d.session_proof_hash ~ '^[0-9a-f]{64}$' and d.observed_family not in ('other','')
       and d.observed_family=p_data->>'family' and r->>'status'='login_confirmed' and r->>'order_id'=d.order_id::text then
     outcome:='MATCH'; why:='proof_verified';
   end if;
   insert into mail_security_events(provider_message_id,email_account_id,event_type,received_at,mail_received_at,
      suspected_order_id,linked_event_id,delta_seconds,verdict,decision_reason,attribution_basis)
   values('proof:'||(p_data->>'message_id'),p_account,'login_confirmed',arrival,arrival,
      case when overlaps_count<=1 then d.order_id end,d.id,seconds,outcome,why,why)
   on conflict do nothing returning id into mid;
   if mid is null then return r; end if;
   update device_access_events set linked_event_id=mid,mail_received_at=arrival,delta_seconds=seconds,verdict=outcome,decision_reason=why
      where id=d.id and linked_event_id is null;
   update orders set proof_verdict=outcome,proof_reason=why where id=d.order_id;
   insert into audit_logs(actor_type,action,entity_type,entity_id,metadata)
   values('system','session_correlation',case when d.order_id is null then 'email_account' else 'order' end,coalesce(d.order_id,p_account),
     jsonb_build_object('verdict',outcome,'decision_reason',why,'delta_seconds',seconds,'linked_event_id',mid,
     'session_intent_at',d.session_intent_at,'mail_received_at',arrival,'observed_context',d.device_name,
     'country',d.country_code,'city',d.city_name,'claimed_device_hint',d.claimed_device_hint,'evidence_image_hash',null));
 end if;
 return r;
end $$;
revoke all on function otp_gate(text,uuid,uuid,jsonb) from public,anon,authenticated;
grant execute on function otp_gate(text,uuid,uuid,jsonb) to service_role;

create table proof_tracking(order_id uuid references orders(id) on delete cascade, fingerprint text, seen_at timestamptz,primary key(order_id,fingerprint));
alter table proof_tracking enable row level security;
create function proof_track(oid uuid,fp text) returns void language plpgsql security definer set search_path=public,pg_temp as $$
begin
 perform 1 from orders where id=oid for update;
 delete from proof_tracking where order_id=oid and seen_at<now()-interval '24 hours';
 if exists(select from proof_tracking where order_id=oid and fingerprint<>fp) then
   perform proof_risk(oid,'multi_device_tracking',30);
 end if;
 insert into proof_tracking values(oid,fp,now()) on conflict(order_id,fingerprint) do update set seen_at=now();
end $$;
revoke all on function proof_track(uuid,text) from public,anon,authenticated;
grant execute on function proof_track(uuid,text) to service_role;

alter function customer_reset_order_device(uuid,text,text,text,jsonb) rename to proof_customer_reset;
revoke all on function proof_customer_reset(uuid,text,text,text,jsonb) from public,anon,authenticated,service_role;
create function customer_reset_order_device(p_order_id uuid,p_tracking_token text,p_verification_input text,p_previous_binding text,p_device jsonb)
returns text language plpgsql security definer set search_path=public,pg_temp as $$
begin
 if not exists(select from orders where id=p_order_id and proof_verdict='MATCH' and risk_score<50 for update)
 then return 'MANUAL_REVIEW'; end if;
 return proof_customer_reset(p_order_id,p_tracking_token,p_verification_input,p_previous_binding,p_device);
end $$;
revoke all on function customer_reset_order_device(uuid,text,text,text,jsonb) from public,anon,authenticated;
grant execute on function customer_reset_order_device(uuid,text,text,text,jsonb) to service_role;

revoke all on function auto_replace_order_account(uuid),admin_resolve_compensation(uuid,boolean) from public,anon,authenticated,service_role;
create function proof_resolve_compensation(p_request_id uuid,p_approve boolean,p_failure text)
returns table(success boolean,replacement_email_account_id uuid,reason text) language plpgsql security definer set search_path=public,pg_temp as $$
declare oid uuid;
begin
 select order_id into oid from compensation_requests where id=p_request_id and ticket_category='compensation' and status='submitted' for update;
 if oid is null or (p_approve and length(trim(coalesce(p_failure,''))) not between 12 and 250) then return; end if;
 if p_approve then
   insert into audit_logs(actor_type,action,entity_type,entity_id,metadata) values('admin','parent_failure_verified','order',oid,
     jsonb_build_object('reason',p_failure,'request',p_request_id));
 end if;
 return query select * from admin_resolve_compensation(p_request_id,p_approve);
end $$;
revoke all on function proof_resolve_compensation(uuid,boolean,text) from public,anon,authenticated;
grant execute on function proof_resolve_compensation(uuid,boolean,text) to service_role;

-- A profile is assigned before login. Rank only confirmed entries, within the current allocation.
create view proof_seats with (security_invoker=true) as
 select x.order_id,x.email_account_id,x.profile_number,o.order_number,c.name as customer_name,x.assigned_at,
 o.declared_device_normalized,o.declared_device_category,o.proof_verdict,o.proof_reason,
 d.device_name,d.city_name,d.country_code,d.session_intent_at,d.mail_received_at,d.delta_seconds,d.id as session_ref,
 history.first_entry,
 case when history.first_entry is not null then row_number() over(partition by x.email_account_id order by history.first_entry,x.assigned_at,x.order_id) end entry_rank
 from account_assignments x join orders o on o.id=x.order_id left join customers c on c.id=o.customer_id
 left join lateral (select min(l.created_at) first_entry from audit_logs l where l.entity_id=o.id and l.entity_type='order'
   and l.action='login_confirmed' and l.created_at>=x.assigned_at) history on true
 left join lateral (select * from device_access_events e where e.order_id=o.id and e.account_id=x.email_account_id
   and e.session_intent_at>=x.assigned_at and e.decision='session_intent' order by e.session_intent_at desc limit 1) d on true
 where x.released_at is null;
revoke all on proof_seats from public,anon,authenticated;
grant select on proof_seats to service_role;
commit;
