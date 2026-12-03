-- Activate and assign in one transaction. A paid order must never become
-- active without the inventory seat chosen by the administrator.
create or replace function public.admin_activate_order_with_account(
  p_order_number text, p_order_id uuid, p_account_id uuid, p_reason text default null
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_order public.orders%rowtype;
  v_account public.email_accounts%rowtype;
  v_claimed uuid;
  v_profile smallint;
  v_now timestamptz := clock_timestamp();
begin
  if p_account_id is null then return jsonb_build_object('code','INVALID_ACCOUNT'); end if;
  begin
    select * into strict v_order from public.orders
    where order_number = p_order_number and (p_order_id is null or id = p_order_id)
    for update;
  exception
    when no_data_found then return jsonb_build_object('code','ORDER_NOT_FOUND');
    when too_many_rows then return jsonb_build_object('code','AMBIGUOUS_ORDER');
  end;
  if v_order.status::text = 'cancelled' or v_order.payment_status in ('refunded','cancelled') then
    return jsonb_build_object('code','ORDER_CANCELLED');
  end if;
  if v_order.status::text = 'expired' or (v_order.expires_at is not null and v_order.expires_at <= v_now) then
    return jsonb_build_object('code','EXPIRY_REQUIRED');
  end if;
  if v_order.payment_status <> 'paid' then return jsonb_build_object('code','ORDER_UNPAID'); end if;

  select * into v_account from public.email_accounts where id = p_account_id;
  if not found or v_account.store_id is distinct from v_order.store_id
      or v_account.service_type is distinct from v_order.service_type then
    return jsonb_build_object('code','INVALID_ACCOUNT');
  end if;
  -- The chosen inventory account determines the seat mode shown to the customer.
  v_order.requested_account_mode := v_account.account_mode;
  v_claimed := public.claim_order_inventory_seat(v_order, p_account_id);
  if v_claimed is null then return jsonb_build_object('code','ACCOUNT_UNAVAILABLE'); end if;

  update public.orders set status = 'active', requested_account_mode = v_account.account_mode,
    tracking_token = coalesce(tracking_token, encode(gen_random_bytes(24), 'hex')),
    assignment_pending_at = null, updated_at = v_now
  where id = v_order.id;
  select profile_number into v_profile from public.account_assignments where order_id = v_order.id;
  perform public.record_customer_evidence(v_order.id, 'ADMIN_ACTION', 'تفعيل الطلب وتسكين الحساب',
    nullif(concat_ws(' • ', 'الحساب: ' || v_account.mailbox_alias,
      case when v_account.service_type::text = 'crunchyroll' and v_profile is not null
        then 'ملف كرانشي رول ' || v_profile end,
      case when nullif(btrim(p_reason), '') is not null
        then 'السبب: ' || left(btrim(p_reason), 1000) end), ''),
    p_created_at => v_now);
  return jsonb_build_object('code','OK','status','active','account_id',v_claimed,'profile_number',v_profile);
end $$;

revoke all on function public.admin_activate_order_with_account(text,uuid,uuid,text)
  from public, anon, authenticated;
grant execute on function public.admin_activate_order_with_account(text,uuid,uuid,text) to service_role;
