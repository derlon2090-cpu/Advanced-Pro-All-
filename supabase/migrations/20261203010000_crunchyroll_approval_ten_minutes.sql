begin;

-- A Crunchyroll approval window is a one-shot customer action. Keep the
-- durable state on the order so retries, devices, and server instances cannot
-- issue a second approval window.
alter table public.orders
  add column if not exists crunchyroll_approval_consumed_at timestamptz,
  add column if not exists crunchyroll_approval_consent_text text,
  add column if not exists crunchyroll_approval_device_hash text,
  add column if not exists crunchyroll_approval_count integer not null default 0
    check (crunchyroll_approval_count between 0 and 1);

create or replace function public.consume_crunchyroll_approval_once(
  p_order_id uuid,
  p_account_id uuid,
  p_token text,
  p_binding_hash text,
  p_consent_text text,
  p_category text default null,
  p_name text default null,
  p_select_device boolean default false
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.orders%rowtype;
  v_result jsonb;
  v_session public.service_reauth_sessions%rowtype;
  v_now timestamptz := clock_timestamp();
  v_expires_at timestamptz := v_now + interval '10 minutes';
  v_action text := case when p_select_device then 'select' else 'start' end;
begin
  -- Serialize only approval consumption for this order without changing the
  -- lock order used by crunchyroll_seat across shared accounts.
  perform pg_advisory_xact_lock(hashtextextended('crunchyroll-approval:' || p_order_id::text, 0));

  select * into v_order from public.orders
    where id = p_order_id and tracking_token = p_token;
  if not found then return jsonb_build_object('code', 'SEAT_UNAVAILABLE'); end if;
  if v_order.crunchyroll_approval_consumed_at is not null
     or v_order.crunchyroll_approval_count >= 1 then
    select * into v_session from public.service_reauth_sessions
      where order_id = p_order_id and email_account_id = p_account_id
        and service_type = 'crunchyroll' and closed_at is null and expires_at > v_now
      order by started_at desc limit 1;
    if v_session.id is not null
      and v_order.device_bind_token_hash = p_binding_hash
      and v_order.crunchyroll_approval_device_hash = p_binding_hash
      and v_order.crunchyroll_approval_consumed_at + interval '10 minutes' > v_now
      and exists (select 1 from public.account_assignments
        where order_id = p_order_id and email_account_id = p_account_id and released_at is null) then
      return jsonb_build_object('code','OK','approvalConsumed',true,'resumed',true,
        'seat',jsonb_build_object('category',v_order.bound_stream_device_type,
          'name',v_order.bound_stream_device_name,
          'verified',v_order.bound_stream_device_fingerprint is not null,
          'swaps_remaining',1-v_order.customer_screen_swaps_used),
        'startedAt',v_session.started_at,'consumedAt',v_order.crunchyroll_approval_consumed_at,
        'expiresAt',least(v_session.expires_at,v_order.crunchyroll_approval_consumed_at + interval '10 minutes'));
    end if;
    return jsonb_build_object(
      'code', 'APPROVAL_ALREADY_CONSUMED',
      'consumedAt', v_order.crunchyroll_approval_consumed_at,
      'expiresAt', v_order.crunchyroll_approval_consumed_at + interval '10 minutes'
    );
  end if;
  if length(btrim(coalesce(p_consent_text, ''))) < 40 then
    return jsonb_build_object('code', 'APPROVAL_CONSENT_REQUIRED');
  end if;

  v_result := public.crunchyroll_seat(
    v_action, p_order_id, p_account_id, p_token, p_binding_hash,
    p_category, p_name, null, null, null, false
  );
  if coalesce(v_result->>'code', '') <> 'OK' then return v_result; end if;

  update public.orders set
    crunchyroll_approval_consumed_at = v_now,
    crunchyroll_approval_consent_text = left(btrim(p_consent_text), 800),
    crunchyroll_approval_device_hash = p_binding_hash,
    crunchyroll_approval_count = 1,
    updated_at = v_now
  where id = p_order_id;

  update public.service_reauth_sessions set expires_at = v_expires_at
  where id = (
    select id from public.service_reauth_sessions
    where order_id = p_order_id and email_account_id = p_account_id
      and service_type = 'crunchyroll' and closed_at is null and expires_at > v_now
    order by started_at desc limit 1
  );

  insert into public.audit_logs
    (store_id, actor_type, action, entity_type, entity_id, metadata)
  values (
    v_order.store_id, 'customer', 'crunchyroll_approval_consumed', 'order', p_order_id,
    jsonb_strip_nulls(jsonb_build_object(
      'order_number', v_order.order_number,
      'approval_count', 1,
      'approval_limit', 1,
      'consent_text', left(btrim(p_consent_text), 800),
      'device_binding_hash', p_binding_hash,
      'stream_device_category', coalesce(p_category, v_order.bound_stream_device_type),
      'stream_device_name', coalesce(nullif(btrim(p_name), ''), v_order.bound_stream_device_name),
      'consumed_at', v_now,
      'window_expires_at', v_expires_at
    ))
  );

  return (v_result - 'expiresAt') || jsonb_build_object(
    'code', 'OK',
    'approvalConsumed', true,
    'consumedAt', v_now,
    'expiresAt', v_expires_at
  );
end;
$$;

revoke all on function public.consume_crunchyroll_approval_once(uuid,uuid,text,text,text,text,text,boolean)
  from public, anon, authenticated;
grant execute on function public.consume_crunchyroll_approval_once(uuid,uuid,text,text,text,text,text,boolean)
  to service_role;

commit;
