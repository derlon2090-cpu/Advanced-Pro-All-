begin;

alter table public.orders
  add column customer_device_resets_used integer not null default 0
  check (customer_device_resets_used between 0 and 1);

update public.orders set customer_device_resets_used = 1 where free_resets_remaining = 0;

-- The existing admin reset and older free-reset RPC already write this balance.
create function public.sync_customer_device_reset_balance() returns trigger
language plpgsql set search_path = public as $$
begin
  new.customer_device_resets_used := 1 - new.free_resets_remaining;
  return new;
end;
$$;

create trigger sync_customer_device_reset_balance
before insert or update of free_resets_remaining on public.orders
for each row execute function public.sync_customer_device_reset_balance();

create table public.customer_device_reset_attempts (
  order_id uuid primary key references public.orders(id) on delete cascade,
  window_started_at timestamptz not null,
  failures integer not null check (failures between 1 and 5)
);
alter table public.customer_device_reset_attempts enable row level security;
revoke all on public.customer_device_reset_attempts from public, anon, authenticated;

create function public.customer_reset_order_device(
  p_order_id uuid, p_tracking_token text, p_owner_proof text, p_transfer_authorized boolean,
  p_previous_binding text, p_device jsonb
) returns text
language plpgsql security definer set search_path = public as $$
declare
  v_order public.orders%rowtype;
  v_email text;
  v_phone text;
  v_now timestamptz := now();
begin
  select * into v_order from public.orders
  where id = p_order_id and tracking_token = p_tracking_token for update;
  if not found then return 'NOT_FOUND'; end if;
  if v_order.status::text not in ('active', 'delivered', 'no_security_action', 'security_action_required', 'awaiting_customer', 'follow_up_complete')
    or v_order.payment_status is distinct from 'paid' or v_order.expires_at is null or v_order.expires_at <= v_now
    or v_order.locked_device_fingerprint_hash is null
    or coalesce(v_order.cooldown_until > v_now, false) then
    return 'DEVICE_RESET_UNAVAILABLE';
  end if;
  if v_order.customer_device_resets_used >= 1 then return 'DEVICE_RESET_USED'; end if;
  if v_order.device_bind_token_hash is distinct from p_previous_binding then return 'DEVICE_RESET_CHANGED'; end if;

  if exists (
    select 1 from public.customer_device_reset_attempts where order_id = p_order_id
      and failures >= 5 and window_started_at > v_now - interval '15 minutes'
  ) then return 'DEVICE_RESET_RATE_LIMITED'; end if;

  select coalesce(nullif(trim(v_order.customer_email), ''), nullif(trim(c.email), '')) into v_email
    from public.orders o left join public.customers c on c.id = o.customer_id where o.id = p_order_id;
  v_phone := regexp_replace(translate(coalesce(v_order.customer_phone, ''), '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹', '01234567890123456789'), '[^0-9]', '', 'g');
  if v_email is not null or length(v_phone) >= 4 then
    if not (coalesce(v_email is not null and lower(v_email) = lower(p_owner_proof), false)
      or coalesce(length(v_phone) >= 4 and right(v_phone, 4) = p_owner_proof, false)) then
      insert into public.customer_device_reset_attempts as attempts (order_id, window_started_at, failures)
        values (p_order_id, v_now, 1)
      on conflict (order_id) do update set
        failures = case when attempts.window_started_at <= v_now - interval '15 minutes' then 1 else attempts.failures + 1 end,
        window_started_at = case when attempts.window_started_at <= v_now - interval '15 minutes' then v_now else attempts.window_started_at end;
      return 'DEVICE_RESET_OWNERSHIP';
    end if;
  elsif p_transfer_authorized is distinct from true then
    return 'DEVICE_RESET_TRANSFER_REQUIRED';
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
  values (v_order.store_id, 'customer', 'customer_device_reset', 'order', p_order_id,
    jsonb_build_object('previous_device', v_order.locked_device_name, 'new_device', p_device->>'name', 'resets_used', 1));
  delete from public.customer_device_reset_attempts where order_id = p_order_id;
  return 'OK';
end;
$$;

revoke all on function public.customer_reset_order_device(uuid, text, text, boolean, text, jsonb) from public, anon, authenticated;
grant execute on function public.customer_reset_order_device(uuid, text, text, boolean, text, jsonb) to service_role;

commit;
