begin;

-- A reset requires the name and fingerprint recorded from the first matching login.
-- It never clears or changes the permanent screen binding.
alter table public.orders
  add column if not exists tv_reset_count integer not null default 0;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'orders_tv_reset_count_range') then
    alter table public.orders add constraint orders_tv_reset_count_range
      check (tv_reset_count between 0 and 1);
  end if;
end $$;

create or replace function public.execute_protected_tv_reset(
  p_order_id uuid,
  p_token text,
  p_binding_hash text,
  p_last4 text,
  p_detected_country text
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_order public.orders%rowtype;
  v_now timestamptz := clock_timestamp();
  v_phone text;
  v_country text := upper(btrim(coalesce(p_detected_country, '')));
begin
  select * into v_order from public.orders
    where id = p_order_id and tracking_token = p_token for update;
  if not found or v_order.device_bind_token_hash is null
    or v_order.device_bind_token_hash is distinct from p_binding_hash
    or v_order.acknowledged_at is null or v_order.payment_status is distinct from 'paid'
    or v_order.status::text not in ('active','delivered','no_security_action','security_action_required','awaiting_customer','follow_up_complete')
    or (v_order.expires_at is not null and v_order.expires_at <= v_now)
    or v_order.cooldown_until > v_now
  then return jsonb_build_object('code','SEAT_UNAVAILABLE'); end if;

  if v_order.bound_stream_device_type is null or not v_order.device_permanently_locked then
    return jsonb_build_object('code','RESET_DEVICE_REQUIRED');
  end if;
  if v_order.tv_reset_count >= 1 then return jsonb_build_object('code','RESET_USED'); end if;
  if nullif(btrim(v_order.bound_stream_device_name),'') is null
    or nullif(btrim(v_order.bound_stream_device_fingerprint),'') is null then
    return jsonb_build_object('code','RESET_DEVICE_UNVERIFIED');
  end if;
  if v_order.crunchyroll_approval_consumed_at is null or v_order.crunchyroll_approval_count <> 1 then
    return jsonb_build_object('code','RESET_NOT_READY');
  end if;
  if not exists (
    select 1 from public.account_assignments a join public.email_accounts ea on ea.id = a.email_account_id
    where a.order_id = p_order_id and a.released_at is null and ea.service_type::text = 'crunchyroll'
      and ea.is_active and ea.archived_at is null
      and coalesce(ea.integrity_status,'healthy') = 'healthy'
      and coalesce(ea.operational_status,'active') <> 'quarantined'
  ) then return jsonb_build_object('code','ACCOUNT_UNHEALTHY'); end if;

  v_phone := regexp_replace(translate(coalesce(v_order.customer_phone,''),
    '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹','01234567890123456789'),'[^0-9]','','g');
  if p_last4 !~ '^[0-9]{4}$' or length(v_phone) < 4 or right(v_phone,4) <> p_last4 then
    return jsonb_build_object('code','RESET_PHONE_INVALID');
  end if;
  if v_country !~ '^[A-Z]{2}$' or coalesce(v_order.registered_country_code,'') !~ '^[A-Za-z]{2}$' then
    return jsonb_build_object('code','RESET_COUNTRY_UNAVAILABLE');
  end if;
  if v_country <> upper(v_order.registered_country_code) then
    return jsonb_build_object('code','RESET_COUNTRY_MISMATCH');
  end if;

  update public.service_reauth_sessions set closed_at = v_now
    where order_id = p_order_id and service_type = 'crunchyroll' and closed_at is null;
  update public.orders set tv_reset_count = 1,
    crunchyroll_approval_consumed_at = null,
    crunchyroll_approval_count = 0,
    crunchyroll_approval_consent_text = null,
    crunchyroll_approval_device_hash = null,
    updated_at = v_now
    where id = p_order_id;

  insert into public.audit_logs
    (store_id, actor_type, action, entity_type, entity_id, metadata)
  values (v_order.store_id, 'customer', 'crunchyroll_same_device_reset', 'order', p_order_id,
    jsonb_build_object('device_category',v_order.bound_stream_device_type,
      'country',v_country,'reset_count',1,'occurred_at',v_now));

  return jsonb_build_object('code','OK','resetCount',1,
    'deviceCategory',v_order.bound_stream_device_type);
end $$;

revoke all on function public.execute_protected_tv_reset(uuid,text,text,text,text)
  from public, anon, authenticated;
grant execute on function public.execute_protected_tv_reset(uuid,text,text,text,text)
  to service_role;

commit;
