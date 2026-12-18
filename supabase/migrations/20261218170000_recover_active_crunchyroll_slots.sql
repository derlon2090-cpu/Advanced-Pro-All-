-- Paid legacy Crunchyroll orders may already be active while their Salla route was
-- still "none". Assign an available parent account without restarting the term.
create or replace function public.allocate_best_slot(p_order_id uuid)
returns jsonb language plpgsql security definer set search_path=public as $$
declare
  v_order public.orders%rowtype;
  v_renewal jsonb;
  v_result record;
  v_account_id uuid;
begin
  select * into v_order from public.orders where id=p_order_id for update;
  if not found or v_order.payment_status<>'paid' then
    return jsonb_build_object('assigned',false);
  end if;
  if v_order.service_type::text='crunchyroll' then
    if v_order.status::text in ('active','delivered') and v_order.expires_at>now() then
      select email_account_id into v_account_id from public.account_assignments
        where order_id=p_order_id and released_at is null;
      if v_account_id is not null then
        return jsonb_build_object('assigned',false,'email_account_id',v_account_id,
          'tracking_token',v_order.tracking_token,'awaitingRestock',false);
      end if;
      v_account_id:=public.claim_order_inventory_seat(v_order);
      if v_account_id is not null then
        return jsonb_build_object('assigned',true,'email_account_id',v_account_id,
          'tracking_token',v_order.tracking_token,'isRenewal',false,'awaitingRestock',false);
      end if;
      return jsonb_build_object('assigned',false,'tracking_token',v_order.tracking_token,
        'isRenewal',false,'awaitingRestock',true);
    end if;
    v_renewal:=public.try_renew_crunchyroll_profile(p_order_id);
    if v_renewal is not null then return v_renewal; end if;
    if v_order.status::text='awaiting_restock' then
      update public.orders set status='pending_assignment' where id=p_order_id;
    end if;
  end if;
  select * into v_result from public.assign_order_to_available_account(p_order_id);
  if v_result.assigned then
    return jsonb_build_object('assigned',true,'email_account_id',v_result.email_account_id,
      'tracking_token',v_result.tracking_token,'isRenewal',false,'awaitingRestock',false);
  end if;
  if v_order.service_type::text='crunchyroll' and v_order.status::text in ('received','pending_assignment','awaiting_restock') then
    update public.orders set status='awaiting_restock',updated_at=now() where id=p_order_id and status::text='pending_assignment';
    insert into public.admin_notifications(dedupe_key,category,severity,title,message,source,action_tab,is_read)
      values('restock:'||p_order_id::text,'inventory','warning','طلب بانتظار تجهيز الدفعة',
        'طلب كرانشي رول مدفوع بانتظار مقعد مطابق.','inventory','accounts',false)
      on conflict(dedupe_key) do nothing;
  end if;
  return jsonb_build_object('assigned',false,'tracking_token',v_result.tracking_token,
    'isRenewal',false,'awaitingRestock',v_order.service_type::text='crunchyroll');
end $$;

-- Heal existing paid orders as soon as this migration is applied.
do $$
declare v_order_id uuid;
begin
  if exists (select 1 from public.system_settings where singleton=true and auto_assignment_paused) then
    return;
  end if;
  for v_order_id in
    select o.id from public.orders o
    where o.service_type::text='crunchyroll' and o.payment_status='paid'
      and o.status::text in ('active','delivered') and o.expires_at>now()
      and not exists (select 1 from public.account_assignments a
        where a.order_id=o.id and a.released_at is null)
    order by o.created_at,o.id
  loop
    perform public.allocate_best_slot(v_order_id);
  end loop;
end $$;
