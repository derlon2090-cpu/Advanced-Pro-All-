-- Only an explicit owner decision through the new RPC can block an order.
-- Existing rejections and archived decisions are never converted to blocks.
alter table public.compensation_requests add column if not exists order_blocked_at timestamptz;

create or replace function public.reject_logout_and_suspend_order(p_id uuid, p_order uuid, p_actor text, p_reason text)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public,pg_temp as $$
declare
  decision jsonb;
  assigned uuid;
  stamp timestamptz;
begin
  if p_order is null or length(coalesce(btrim(p_reason),'')) not between 3 and 250 then
    return '{"status":"invalid"}';
  end if;
  -- Keep the same parent -> order -> report lock order as review_seat_logout.
  perform 1 from email_accounts where id=(select old_email_account_id from compensation_requests where id=p_id and order_id=p_order) for update;
  perform 1 from orders where id=p_order and service_type='crunchyroll' and payment_status='paid'
    and archived_at is null and status in ('active','delivered','suspended') and expires_at>now()
    and lower(coalesce(salla_status,'')) not in ('cancelled','canceled','refunded','ملغى','مسترد') for update;
  if not found then return '{"status":"inactive"}'; end if;
  perform 1 from compensation_requests where id=p_id and order_id=p_order and reason='signed_out' for update;
  if not found then return '{"status":"invalid"}'; end if;
  select a.id into assigned from account_assignments a join compensation_requests c on c.id=p_id
    where a.order_id=p_order and a.released_at is null and a.reassigned_at is null
      and a.status not in ('revoked','expired') and a.assigned_at<=c.created_at
      and (c.old_email_account_id is null or c.old_email_account_id=a.email_account_id)
    for update of a;
  if assigned is null and exists(select from compensation_requests where id=p_id and ticket_category='otp_device_reset')
    then return '{"status":"seat_changed"}'; end if;
  decision:=public.review_seat_logout(p_id,'reject',p_actor,btrim(p_reason));
  if decision->>'status' is distinct from 'rejected' then return decision; end if;
  stamp:=clock_timestamp();
  update orders set status='suspended',login_grant_until=null,updated_at=stamp where id=p_order;
  update compensation_requests set order_blocked_at=stamp where id=p_id;
  update otp_sessions set status='cancelled',sealed=null,expires_at=stamp,reveal_expires_at=null
    where order_id=p_order and (status='waiting' or sealed is not null or reveal_expires_at>stamp);
  update service_reauth_sessions set closed_at=stamp where order_id=p_order and closed_at is null;
  insert into audit_logs(actor_type,action,entity_type,entity_id,metadata) values
    ('admin','logout_order_suspended','order',p_order,jsonb_build_object('admin',p_actor,'ticket_id',p_id,'assignment_id',assigned));
  return jsonb_build_object('status','rejected','blocked',true,'orderId',p_order,'assignmentId',assigned);
end $$;
revoke all on function public.reject_logout_and_suspend_order(uuid,uuid,text,text) from public,anon,authenticated;
grant execute on function public.reject_logout_and_suspend_order(uuid,uuid,text,text) to service_role;
notify pgrst, 'reload schema';
