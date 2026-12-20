begin;

alter table public.compensation_requests
  add column if not exists ticket_category text not null default 'compensation',
  add column if not exists proof_image_data text,
  add column if not exists proof_image_mime text,
  add column if not exists raw_device_name text,
  add column if not exists raw_os_version text,
  add column if not exists normalized_device_label text,
  add column if not exists normalized_os_version text,
  add column if not exists whatsapp_phone text,
  add column if not exists reset_status text,
  add column if not exists reset_approved_expires_at timestamptz;

create unique index if not exists one_otp_reset_request_per_order
  on public.compensation_requests(order_id) where ticket_category='otp_device_reset';

create or replace function public.submit_otp_reset_request(
  p_order_id uuid, p_proof text, p_mime text, p_hash text,
  p_device text, p_os text, p_whatsapp text)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare o public.orders%rowtype; ticket public.compensation_requests%rowtype;
begin
  select * into o from public.orders where id=p_order_id for update;
  if not found or not o.primary_login_used or o.reset_login_used or o.vault_frozen
    or o.payment_status is distinct from 'paid' or o.expires_at<=now()
    or o.status::text in ('failed','suspended_security','cancelled','expired','suspended')
    then return '{"status":"ineligible"}'::jsonb; end if;
  select * into ticket from public.compensation_requests
    where order_id=p_order_id and ticket_category='otp_device_reset' for update;
  if found then return jsonb_build_object('status',ticket.reset_status,'id',ticket.id); end if;
  insert into public.compensation_requests(order_id,reason,customer_note,status,review_mode,
    ticket_category,proof_image_data,proof_image_mime,evidence_image_hash,raw_device_name,raw_os_version,
    normalized_device_label,normalized_os_version,whatsapp_phone,reset_status)
  values(p_order_id,'signed_out','طلب تصفير الجهاز الوحيد','submitted','manual_review',
    'otp_device_reset',p_proof,p_mime,p_hash,p_device,p_os,p_device,p_os,p_whatsapp,'pending_admin')
  returning * into ticket;
  insert into public.audit_logs(actor_type,action,entity_type,entity_id,metadata)
    values('customer','otp_reset_requested','order',p_order_id,jsonb_build_object('ticket_id',ticket.id,'proof_hash',p_hash));
  return jsonb_build_object('status','pending_admin','id',ticket.id);
end $$;

create or replace function public.resolve_otp_reset_request(p_id uuid,p_approve boolean,p_reason text)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare ticket public.compensation_requests%rowtype; o public.orders%rowtype;
begin
  select * into ticket from public.compensation_requests where id=p_id and ticket_category='otp_device_reset' for update;
  if not found or ticket.reset_status<>'pending_admin' then return '{"status":"not_pending"}'::jsonb; end if;
  select * into o from public.orders where id=ticket.order_id for update;
  if not found or o.reset_login_used or not o.primary_login_used or o.vault_frozen or ticket.proof_image_data is null then return '{"status":"ineligible"}'::jsonb; end if;
  update public.compensation_requests set status=case when p_approve then 'approved' else 'rejected' end,
    reset_status=case when p_approve then 'approved_ready' else 'rejected' end,
    reset_approved_expires_at=case when p_approve then now()+interval '24 hours' else null end,
    decision_reason=case when p_approve then null else left(p_reason,500) end,reviewed_at=now()
    where id=p_id;
  insert into public.audit_logs(actor_type,action,entity_type,entity_id,metadata)
    values('admin',case when p_approve then 'otp_reset_approved' else 'otp_reset_rejected' end,
      'order',ticket.order_id,jsonb_build_object('ticket_id',p_id,'reason',p_reason));
  return jsonb_build_object('status',case when p_approve then 'approved_ready' else 'rejected' end);
end $$;

create or replace function public.finish_otp_reset_request()
returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
begin
  if new.reset_login_used and not old.reset_login_used then
    update public.compensation_requests set reset_status='consumed'
      where order_id=new.id and ticket_category='otp_device_reset' and reset_status='approved_ready';
  end if;
  return new;
end $$;
drop trigger if exists finish_otp_reset_request on public.orders;
create trigger finish_otp_reset_request after update of reset_login_used on public.orders
  for each row execute function public.finish_otp_reset_request();

revoke all on function public.submit_otp_reset_request(uuid,text,text,text,text,text,text) from public;
revoke all on function public.resolve_otp_reset_request(uuid,boolean,text) from public;
grant execute on function public.submit_otp_reset_request(uuid,text,text,text,text,text,text) to service_role;
grant execute on function public.resolve_otp_reset_request(uuid,boolean,text) to service_role;

-- Preserve the original consent and device checks, while letting an approved
-- reset use the consent already recorded for that same order and account.
do $$
declare definition text; needle text := 'and created_at>t-interval ''10 minutes'' order by created_at desc limit 1';
begin
  definition := pg_get_functiondef('public.otp_gate(text,uuid,uuid,jsonb)'::regprocedure);
  if position(needle in definition)=0 then raise exception 'OTP gate consent clause changed'; end if;
  execute replace(definition,needle,
    'and (created_at>t-interval ''10 minutes'' or (p_action in (''request'',''poll'') and exists (select 1 from public.compensation_requests r where r.order_id=target and r.ticket_category=''otp_device_reset'' and r.reset_status=''approved_ready'' and r.reset_approved_expires_at>t))) order by created_at desc limit 1');
end $$;
commit;
