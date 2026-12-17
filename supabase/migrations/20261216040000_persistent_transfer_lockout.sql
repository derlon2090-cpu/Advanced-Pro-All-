begin;

alter table public.orders
  add column if not exists transfer_failed_attempts integer not null default 0,
  add column if not exists transfer_locked_until timestamptz;

-- Device transfer ownership is proven only with the last four digits of the
-- registered phone number. The previous
-- device-issued transfer code is intentionally removed from this contract.
create or replace function public.customer_reset_order_device(
  p_order_id uuid, p_tracking_token text, p_verification_input text,
  p_previous_binding text, p_device jsonb
) returns text
language plpgsql security definer set search_path = public as $$
declare
  v_order public.orders%rowtype;
  v_phone text;
  v_input text := trim(coalesce(p_verification_input, ''));
  v_now timestamptz := now();
begin
  select * into v_order from public.orders
  where id = p_order_id and tracking_token = p_tracking_token for update;
  if not found then return 'NOT_FOUND'; end if;
  if v_order.transfer_locked_until > v_now or v_order.transfer_failed_attempts >= 3 then
    return 'DEVICE_RESET_LOCKED';
  end if;

  if v_order.status::text not in ('active', 'pending_assignment', 'delivered', 'no_security_action', 'security_action_required', 'awaiting_customer', 'follow_up_complete')
    or v_order.payment_status is distinct from 'paid' or v_order.expires_at is null or v_order.expires_at <= v_now
    or v_order.locked_device_fingerprint_hash is null
    or coalesce(v_order.cooldown_until > v_now, false) then
    return 'DEVICE_RESET_UNAVAILABLE';
  end if;
  if v_order.customer_device_resets_used >= 1 then return 'DEVICE_RESET_USED'; end if;
  if v_order.device_bind_token_hash is distinct from p_previous_binding then return 'DEVICE_RESET_CHANGED'; end if;

  v_phone := regexp_replace(translate(coalesce(v_order.customer_phone, ''), '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹', '01234567890123456789'), '[^0-9]', '', 'g');
  v_input := regexp_replace(translate(v_input, '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹', '01234567890123456789'), '^\s+|\s+$', '', 'g');

  if not coalesce(length(v_phone) >= 4 and v_input ~ '^[0-9]{4}$' and right(v_phone, 4) = v_input, false) then
    update public.orders set
      transfer_failed_attempts = transfer_failed_attempts + 1,
      transfer_locked_until = case when transfer_failed_attempts + 1 >= 3 then 'infinity'::timestamptz else null end
    where id = p_order_id;
    if v_order.transfer_failed_attempts + 1 >= 3 then
      insert into public.admin_notifications (dedupe_key, category, severity, title, message, source, action_tab, is_read)
      values ('transfer-lock:' || p_order_id::text, 'security', 'critical', 'قفل نقل الجهاز',
        'تم قفل نقل الجهاز بعد ثلاث محاولات خاطئة للطلب ' || v_order.order_number, 'device-transfer', 'security', false)
      on conflict (dedupe_key) do nothing;
      return 'DEVICE_RESET_LOCKED_NEW';
    end if;
    return 'DEVICE_RESET_OWNERSHIP';
  end if;

  update public.orders set
    free_resets_remaining = 0,
    device_bind_token_hash = p_device->>'token_hash',
    locked_device_fingerprint_hash = p_device->>'physical_hash',
    locked_device_name = p_device->>'name',
    device_physical_signals = p_device->'signals',
    trusted_browser_hashes = jsonb_build_array(p_device->>'browser_hash'),
    locked_browser_fingerprint_hash = p_device->>'browser_hash',
    locked_browser_family = p_device->>'browser_family',
    locked_os_name = p_device->>'os',
    registered_city_hash = p_device->>'city_hash',
    registered_city_name = p_device->>'city_name',
    registered_country_code = p_device->>'country',
    device_last_seen_at = v_now,
    device_transfer_locked_until = null,
    transfer_failed_attempts = 0,
    transfer_locked_until = null,
    active_login_window_until = null,
    updated_at = v_now
  where id = p_order_id;

  update public.service_reauth_sessions set closed_at = v_now where order_id = p_order_id and closed_at is null;
  insert into public.device_access_events (
    order_id, physical_core_hash, browser_dna_hash, device_name, city_hash, city_name, country_code, decision, confidence
  ) values (
    p_order_id, p_device->>'physical_hash', p_device->>'browser_hash', p_device->>'name',
    p_device->>'city_hash', p_device->>'city_name', p_device->>'country', 'customer_device_reset', 1
  );
  insert into public.audit_logs (store_id, actor_type, action, entity_type, entity_id, metadata)
  values (
    v_order.store_id, 'customer', 'customer_device_reset', 'order', p_order_id,
    jsonb_strip_nulls(jsonb_build_object(
      'order_number', v_order.order_number,
      'portal', nullif(p_device->>'portal', ''),
      'previous_device', v_order.locked_device_name,
      'new_device', p_device->>'name',
      'previous_device_fingerprint', v_order.locked_device_fingerprint_hash,
      'new_device_fingerprint', p_device->>'physical_hash',
      'previous_browser_fingerprint', v_order.locked_browser_fingerprint_hash,
      'new_browser_fingerprint', p_device->>'browser_hash',
      'reset_used', true,
      'resets_used', 1,
      'reset_at', v_now
    ))
  );
  delete from public.customer_device_reset_attempts where order_id = p_order_id;
  return 'OK';
end;
$$;

revoke all on function public.customer_reset_order_device(uuid, text, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.customer_reset_order_device(uuid, text, text, text, jsonb) to service_role;

drop function if exists public.customer_reset_order_device(uuid, text, text, boolean, text, jsonb);

commit;
