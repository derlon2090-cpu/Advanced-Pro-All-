begin;
set local lock_timeout='3s';
alter table public.compensation_requests
  add column if not exists reset_activated_at timestamptz,
  add column if not exists reset_review_binding text,
  add column if not exists reset_review_assignment uuid;
-- The new RPC is the only review entrypoint used by the server.
revoke all on function public.resolve_otp_reset_request(uuid,boolean,text) from service_role;

-- The warranty form already verified the signed invitation, device, nonce and image.
-- Run after proof_evidence so its replay checks, nonce and fingerprint stay intact.
create or replace function public.route_crunchyroll_logout() returns trigger
language plpgsql set search_path=pg_catalog,public,pg_temp as $$
declare parent uuid;
begin
  if new.ticket_category <> 'compensation' or new.reason <> 'signed_out'
     or new.status <> 'submitted' or new.device_mismatch_blocked then return new; end if;
  if not exists(select from orders where id=new.order_id and service_type='crunchyroll'
                and requested_account_mode in ('shared','private')) then return new; end if;
  select s.email_account_id into parent from account_assignments s join email_accounts a on a.id=s.email_account_id
    where s.order_id=new.order_id and s.released_at is null and s.reassigned_at is null
    and s.status not in ('expired','revoked') and ((a.account_mode='shared' and s.profile_number between 1 and 4) or (a.account_mode='private' and coalesce(s.profile_number,1) between 1 and 4))
    and a.is_active and a.archived_at is null and a.account_mode=(select requested_account_mode from orders where id=new.order_id) and a.service_type='crunchyroll';
  if parent is null or new.evidence_image_url is null or new.evidence_image_url !~ '^data:image/(jpeg|png|webp);base64,'
    then raise exception 'invalid logout evidence or assignment' using errcode='23514'; end if;
  new.old_email_account_id:=parent;
  new.ticket_category:='otp_device_reset';
  new.reset_status:='pending_admin';
  new.review_mode:='manual_review';
  new.proof_image_data:=new.evidence_image_url;
  new.proof_image_mime:=split_part(substr(new.evidence_image_url,6),';',1);
  new.evidence_image_url:=null;
  return new;
end $$;
drop trigger if exists route_crunchyroll_logout on public.compensation_requests;
create trigger route_crunchyroll_logout before insert on public.compensation_requests
  for each row when (new.reason='signed_out' and new.ticket_category='compensation')
  execute function public.route_crunchyroll_logout();

-- Approval is a review decision only. Confirmation consumes that review exactly once.
create or replace function public.review_seat_logout(p_id uuid,p_action text,p_actor text,
  p_reason text default null,p_order uuid default null,p_assignment uuid default null)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public,pg_temp as $$
declare
  t compensation_requests%rowtype; o orders%rowtype; s account_assignments%rowtype;
  target uuid; parent uuid; stamp timestamptz; result jsonb; initial boolean;
begin
  if coalesce(p_action,'') not in ('approve','reject','confirm') or nullif(trim(p_actor),'') is null
    then return '{"status":"invalid"}'; end if;
  select order_id,old_email_account_id into target,parent from compensation_requests where id=p_id and reason='signed_out';
  if target is null then return '{"status":"missing"}'; end if;
  perform 1 from email_accounts where id=parent for update;
  select * into strict o from orders where id=target for update;
  select * into t from compensation_requests where id=p_id and order_id=target for update;
  if not found or o.service_type is distinct from 'crunchyroll' or t.device_mismatch_blocked
    or not (t.ticket_category='otp_device_reset' or
      (p_action='reject' and t.ticket_category='compensation' and o.requested_account_mode in ('shared','private')))
    then return '{"status":"invalid"}'; end if;
  stamp:=clock_timestamp();
  if p_action<>'confirm' and (t.status<>'submitted' or
      (t.ticket_category='otp_device_reset' and t.reset_status is distinct from 'pending_admin'))
    then return '{"status":"not_pending"}'; end if;
  if p_action='reject' then
    if length(coalesce(trim(p_reason),''))<3 then return '{"status":"invalid"}'; end if;
    update compensation_requests set status='rejected',reviewed_at=stamp,
      reset_status=case when ticket_category='otp_device_reset' then 'rejected' end,
      decision_reason=left(trim(p_reason),500) where id=p_id;
    result:='{"status":"rejected"}';
  else
    select * into s from account_assignments where order_id=target and email_account_id=parent
      and released_at is null and reassigned_at is null and status not in ('expired','revoked')
      and ((o.requested_account_mode='shared' and profile_number between 1 and 4) or (o.requested_account_mode='private' and coalesce(profile_number,1) between 1 and 4)) and assigned_at<=t.created_at
      and (customer_expires_at is null or customer_expires_at>stamp) for update;
    if not found or not exists(select from email_accounts where id=parent and service_type='crunchyroll'
      and account_mode=o.requested_account_mode and is_active and archived_at is null)
      or o.archived_at is not null or o.payment_status is distinct from 'paid' or o.status not in ('active','delivered')
      or lower(coalesce(o.salla_status::text,'')) in ('cancelled','canceled','refunded','ملغى','مسترد')
      or o.expires_at is null or o.expires_at<=stamp or o.vault_frozen or o.proof_verdict='CONFLICT'
      or o.device_bind_token_hash is null or o.reset_login_used or o.login_grant_until>stamp
      or t.proof_image_data is null or t.proof_image_mime is null or t.reset_activated_at is not null
      or o.primary_login_used is distinct from (o.otp_confirmed_at is not null)
      then return '{"status":"ineligible"}'; end if;
    if p_action='approve' then
      update compensation_requests set status='approved',reset_status='approved_ready',reviewed_at=stamp,
        reset_review_assignment=s.id,reset_review_binding=o.device_bind_token_hash,
        reset_approved_expires_at=least(o.expires_at,s.customer_expires_at,stamp+interval '24 hours'),
        decision_reason=null where id=p_id;
      result:=jsonb_build_object('status','approved_ready','orderId',target,'assignmentId',s.id);
    else
      if p_order is distinct from target or p_assignment is distinct from s.id or t.status<>'approved'
        or t.reset_review_assignment is distinct from s.id or t.reset_review_binding is distinct from o.device_bind_token_hash
        or t.reset_status is distinct from 'approved_ready' or t.reviewed_at is null
        or not coalesce(t.reset_approved_expires_at>stamp,false)
        or greatest(o.otp_last_delivery_at,o.otp_confirmed_at,o.login_grant_used_at)>t.reviewed_at
        or exists(select from otp_sessions where order_id=target and status in ('waiting','approved','allowed_with_note','revealed') and expires_at>stamp)
        then return '{"status":"unavailable"}'; end if;
      initial:=not o.primary_login_used and o.otp_last_delivery_at is null;
      if initial then
        -- No previous delivery: restore the empty-window counter only. Never stack a second entitlement.
        update orders set empty_window_retries=0 where id=target;
      else
        result:=public.manage_login_attempt(target,p_actor,'grant_login','طلب تعويض خروج معتمد '||p_id,null);
        if result->>'status' is distinct from 'ok' then return '{"status":"unavailable"}'; end if;
        update orders set login_grant_until=least(login_grant_until,t.reset_approved_expires_at) where id=target;
      end if;
      update compensation_requests set reset_activated_at=stamp where id=p_id;
      result:=jsonb_build_object('status','ok','initial',initial);
    end if;
  end if;
  insert into audit_logs(actor_type,action,entity_type,entity_id,metadata) values('admin',
    case p_action when 'confirm' then 'otp_reset_activated' when 'approve' then 'otp_reset_approved' else 'otp_reset_rejected' end,
    'order',target,jsonb_build_object('admin',p_actor,'ticket_id',p_id,'assignment_id',s.id,'initial',initial));
  return result;
end $$;
revoke all on function public.review_seat_logout(uuid,text,text,text,uuid,uuid) from public,anon,authenticated;
grant execute on function public.review_seat_logout(uuid,text,text,text,uuid,uuid) to service_role;
-- A private account uses the same one-window permission as a shared seat.
-- Keep the private viewing fields and the existing proof / consent checks.
do $patch$
declare
  wrapper text:=replace(pg_get_functiondef('public.granted_otp_gate(text,uuid,uuid,jsonb)'::regprocedure),chr(13),'');
  core text:=replace(pg_get_functiondef('public.otp_gate_core(text,uuid,uuid,jsonb)'::regprocedure),chr(13),'');
begin
  wrapper:=replace(wrapper,$b$-- Private viewing retains session evidence and portal binding.
   if exists(select from public.email_accounts where id=p_account and account_mode='private') then
     return public.correlated_otp_gate(p_action,p_account,p_order,p_data);
   end if;
   $b$,'');
  if position('return public.correlated_otp_gate(' in wrapper)>0 or position('authorized:=coalesce(o.login_grant_until' in wrapper)=0 then
    raise exception 'Unrecognized private login gate';
  end if;
  if position('login_confirmed_private' in wrapper)=0 then
    wrapper:=replace(wrapper,'in (''login_confirmed_reset_available'',''login_confirmed_final'',''ready_primary''',
      'in (''login_confirmed_private'',''login_confirmed_reset_available'',''login_confirmed_final'',''ready_primary''');
  end if;
  if position('login_confirmed_private' in wrapper)=0 then raise exception 'Missing private poll transition'; end if;
  execute wrapper;
  if position('private_viewing_category' in core)>0 and position('keep the approved viewing platform' in core)=0 then
    core:=replace(core,'update orders set private_viewing_category=p_data->>''device_category'',',
      $b$-- keep the approved viewing platform after a delivered code
      if (o.primary_login_used or o.otp_last_delivery_at is not null) and o.bound_stream_device_type is not null
        and o.bound_stream_device_type is distinct from p_data->>'device_category' then
        return '{"status":"blocked_device_mismatch","code":"DEVICE_MISMATCH_FOR_RESET"}'::jsonb;
      end if;
      update orders set private_viewing_category=p_data->>'device_category',$b$);
    if position('keep the approved viewing platform' in core)=0 then raise exception 'Unknown private viewing gate'; end if;
    execute core;
  end if;
end $patch$;
commit;
