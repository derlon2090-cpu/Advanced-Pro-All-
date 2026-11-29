alter type public.order_status add value if not exists 'active';
alter type public.order_status add value if not exists 'suspended';
alter type public.order_status add value if not exists 'cancelled';

-- The assignment row is the seat. Serialize claims on the account, and let
-- callers hold the order lock before changing its assignment.
create or replace function public.claim_order_inventory_seat(p_order public.orders, p_account_id uuid default null)
returns uuid language plpgsql security definer set search_path=public as $$
declare
  v_account_id uuid;
begin
  select ea.id into v_account_id
  from public.email_accounts ea
  cross join lateral (
    select count(*) as occupied
    from public.account_assignments aa
    join public.orders o on o.id = aa.order_id
    where aa.email_account_id = ea.id and aa.released_at is null
      and aa.order_id <> p_order.id
      and o.status::text not in ('expired','cancelled')
      and (o.expires_at is null or o.expires_at > now())
  ) seats
  where (p_account_id is null or ea.id = p_account_id)
    and ea.store_id = p_order.store_id and ea.service_type = p_order.service_type
    and ea.account_mode = p_order.requested_account_mode
    and ea.is_active and ea.archived_at is null
    and coalesce(ea.integrity_status, 'healthy') = 'healthy'
    and coalesce(ea.operational_status, 'available') = 'available'
    and (ea.subscription_expires_at is null or ea.subscription_expires_at > now())
    and seats.occupied < ea.max_slots
  order by
    (ea.last_provisioned_at is null or ea.last_provisioned_at <= now() - interval '60 seconds') desc,
    seats.occupied, ea.health_score desc, ea.last_provisioned_at asc nulls first, ea.created_at, ea.id
  for update of ea skip locked limit 1;

  if v_account_id is null then return null; end if;

  -- Recheck after locking. The candidate scan may have used an older snapshot.
  if (select count(*) from public.account_assignments aa
      join public.orders o on o.id = aa.order_id
      where aa.email_account_id = v_account_id and aa.released_at is null
        and aa.order_id <> p_order.id and o.status::text not in ('expired','cancelled')
        and (o.expires_at is null or o.expires_at > now()))
    >= (select max_slots from public.email_accounts where id = v_account_id)
  then return null; end if;

  insert into public.account_assignments(order_id, email_account_id)
    values (p_order.id, v_account_id)
    on conflict (order_id) do update set
      email_account_id = excluded.email_account_id, assigned_at = now(), released_at = null;
  update public.email_accounts set last_provisioned_at = now() where id = v_account_id;
  return v_account_id;
end $$;

create or replace function public.assign_order_to_available_account(p_order_id uuid)
returns table (assigned boolean, email_account_id uuid, tracking_token text)
language plpgsql security definer set search_path=public as $$
declare
  v_order public.orders%rowtype;
  v_account_id uuid;
  v_token text;
begin
  select * into strict v_order from public.orders where id = p_order_id for update;
  select aa.email_account_id into v_account_id from public.account_assignments aa
    where aa.order_id = p_order_id and aa.released_at is null;

  -- Salla may redeliver paid events after an administrative action.
  if v_order.payment_status <> 'paid' or v_order.status::text not in ('received','pending_assignment') then
    return query select false, null::uuid, v_order.tracking_token;
    return;
  end if;
  if v_account_id is not null then
    return query select false, v_account_id, v_order.tracking_token;
    return;
  end if;

  v_account_id := public.claim_order_inventory_seat(v_order);
  if v_account_id is null then
    update public.orders set status = 'pending_assignment',
      assignment_pending_at = coalesce(assignment_pending_at, now()), updated_at = now() where id = p_order_id;
    return query select false, null::uuid, v_order.tracking_token;
    return;
  end if;

  v_token := coalesce(v_order.tracking_token, encode(gen_random_bytes(24), 'hex'));
  update public.orders set tracking_token = v_token, status = 'delivered', starts_at = now(),
    expires_at = now() + make_interval(days => greatest(coalesce(duration_days, 30), 1)),
    warranty_expires_at = case when has_warranty
      then now() + make_interval(days => greatest(coalesce(warranty_days, duration_days, 30), 1)) end,
    assignment_pending_at = null, updated_at = now()
  where id = p_order_id;
  return query select true, v_account_id, v_token;
end $$;

create or replace function public.admin_create_manual_order(p_fields jsonb, p_assign boolean, p_note text)
returns jsonb language plpgsql security definer set search_path=public as $$
declare
  v_order public.orders%rowtype := jsonb_populate_record(null::public.orders, p_fields);
  v_account_id uuid;
begin
  if v_order.status::text not in ('active','suspended') or v_order.status is null
    or v_order.expires_at <= now() then
    return jsonb_build_object('code','INVALID_EXPIRY');
  end if;
  insert into public.orders (
    store_id, customer_id, salla_order_id, order_number, product_name, service_type, requested_account_mode,
    customer_phone, customer_email, payment_status, status, access_token_hash, access_token_expires_at,
    tracking_token, duration_days, starts_at, expires_at, has_warranty, warranty_days, warranty_expires_at, acknowledgment_text
  ) values (
    v_order.store_id, v_order.customer_id, v_order.salla_order_id, v_order.order_number, v_order.product_name,
    v_order.service_type, v_order.requested_account_mode, v_order.customer_phone, v_order.customer_email, 'paid',
    v_order.status, v_order.access_token_hash, v_order.access_token_expires_at, v_order.tracking_token,
    v_order.duration_days, v_order.starts_at, v_order.expires_at, v_order.has_warranty, v_order.warranty_days,
    v_order.warranty_expires_at, v_order.acknowledgment_text
  ) returning * into v_order;
  if p_assign then
    v_account_id := public.claim_order_inventory_seat(v_order);
  end if;

  perform public.record_customer_evidence(v_order.id, 'ADMIN_ACTION', 'تسجيل طلب يدوي',
    concat_ws(' • ', case when v_order.status::text = 'suspended' then 'الحالة الابتدائية مجمّد' else 'الحالة الابتدائية ساري' end,
      case when not p_assign then 'بدون تسكين' when v_account_id is null then 'بانتظار توفر حساب' else 'تم التسكين' end,
      case when nullif(btrim(p_note), '') is not null then 'الملاحظة: ' || left(btrim(p_note), 1000) end));
  return jsonb_build_object('code','OK','id',v_order.id,'assigned',v_account_id is not null);
exception when unique_violation then
  return jsonb_build_object('code','DUPLICATE_ORDER');
end $$;

create or replace function public.admin_order_lifecycle_action(
  p_order_number text, p_action text, p_order_id uuid default null, p_reason text default null,
  p_days integer default null, p_expires_at timestamptz default null, p_account_id uuid default null
)
returns jsonb language plpgsql security definer set search_path=public as $$
declare
  v_order public.orders%rowtype;
  v_assignment public.account_assignments%rowtype;
  v_now timestamptz;
  v_expiry timestamptz;
  v_status text;
  v_title text;
  v_details text;
  v_account uuid;
  v_released boolean := false;
begin
  begin
    select * into strict v_order from public.orders
    where order_number = p_order_number and (p_order_id is null or id = p_order_id)
    for update;
  exception
    when no_data_found then return jsonb_build_object('code','ORDER_NOT_FOUND');
    when too_many_rows then return jsonb_build_object('code','AMBIGUOUS_ORDER');
  end;

  v_now := clock_timestamp();
  v_status := v_order.status::text;
  v_expiry := v_order.expires_at;
  select * into v_assignment from public.account_assignments where order_id = v_order.id;

  if p_action in ('activate','suspend','extend_days','reassign_account') and
      (v_status = 'cancelled' or v_order.payment_status in ('refunded','cancelled')) then
    return jsonb_build_object('code','ORDER_CANCELLED');
  end if;
  if p_action in ('activate','suspend','reassign_account') and
      (v_status = 'expired' or v_expiry <= v_now) then
    return jsonb_build_object('code','EXPIRY_REQUIRED');
  end if;
  if p_action in ('activate','suspend','extend_days','reassign_account') and v_order.payment_status <> 'paid' then
    return jsonb_build_object('code','ORDER_UNPAID');
  end if;

  case p_action
    when 'cancel' then
      v_title := 'إلغاء الطلب بقرار إداري';
      v_status := 'cancelled';
    when 'expire' then
      if v_status = 'cancelled' then return jsonb_build_object('code','ORDER_CANCELLED'); end if;
      v_title := 'إنهاء الاشتراك بقرار إداري';
      v_status := 'expired';
      if v_order.status::text <> 'expired' or v_expiry is null then v_expiry := v_now; end if;
    when 'suspend' then
      v_title := 'تجميد الطلب مؤقتًا';
      v_status := 'suspended';
    when 'activate' then
      v_title := 'تفعيل الطلب';
      v_status := 'active';
    when 'extend_days' then
      if (p_days is null) = (p_expires_at is null) or p_days not between 1 and 3660
        or (p_expires_at is not null and (not isfinite(p_expires_at) or p_expires_at <= v_now)) then
        return jsonb_build_object('code','INVALID_EXPIRY');
      end if;
      if v_status = 'expired' or v_expiry <= v_now then v_status := 'active'; end if;
      v_expiry := coalesce(p_expires_at,
        greatest(v_expiry, v_now) + make_interval(days => p_days));
      v_title := 'تعديل مدة الاشتراك';
      v_details := 'تاريخ الانتهاء: ' || to_char(v_expiry at time zone 'Asia/Riyadh', 'YYYY-MM-DD HH24:MI') || ' بتوقيت الرياض';
    when 'reset_device_lock' then
      v_title := 'فك قفل المتصفح والجهاز';
      v_details := 'مُسح ربط الجهاز وأُعيدت فرصة النقل المجاني.';
      update public.orders set locked_device_fingerprint_hash = null, locked_device_name = null,
        device_physical_signals = null, trusted_browser_hashes = '[]'::jsonb, device_bind_token_hash = null,
        locked_browser_fingerprint_hash = null, locked_browser_family = null, locked_os_name = null,
        registered_city_hash = null, registered_city_name = null, registered_country_code = null,
        device_last_seen_at = null, device_transfer_locked_until = null, active_login_window_until = null,
        customer_device_resets_used = 0, free_resets_remaining = 1
      where id = v_order.id;
    when 'reset_stream_screen' then
      if v_order.service_type::text <> 'crunchyroll' then return jsonb_build_object('code','WRONG_SERVICE'); end if;
      v_title := 'فك قفل شاشة المشاهدة';
      update public.orders set bound_stream_device_type = null, bound_stream_device_name = null,
        bound_stream_device_fingerprint = null, bound_stream_at = null, bound_stream_last_seen_at = null,
        customer_screen_swaps_used = 0 where id = v_order.id;
      delete from public.crunchyroll_screen_swap_attempts where order_id = v_order.id;
    when 'clear_strikes' then
      v_title := 'تصفير المخالفات وفك التجميد الأمني';
      update public.orders set security_strikes = 0, cooldown_until = null where id = v_order.id;
      delete from public.order_verification_bursts where order_id = v_order.id;
      if v_status = 'suspended_security' and v_order.payment_status = 'paid' and
        (v_expiry is null or v_expiry > v_now) then v_status := 'active'; end if;
    when 'reassign_account' then
      if p_account_id is null or (p_account_id = v_assignment.email_account_id and v_assignment.released_at is null)
        then return jsonb_build_object('code','INVALID_ACCOUNT'); end if;
      v_account := public.claim_order_inventory_seat(v_order, p_account_id);
      if v_account is null then return jsonb_build_object('code','ACCOUNT_UNAVAILABLE'); end if;
      v_title := case when v_assignment.id is null then 'تسكين الطلب إداريًا' else 'نقل الطلب إلى حساب آخر' end;
      select concat_ws(' • ', 'الحساب الجديد: ' || ea.mailbox_alias, 'الحساب السابق: ' || previous.mailbox_alias)
      into v_details from public.email_accounts ea
      left join public.email_accounts previous on previous.id = v_assignment.email_account_id where ea.id = v_account;
    else
      return jsonb_build_object('code','INVALID_ACTION');
  end case;

  -- A renewed seat may have been reclaimed already, or have passed its expiry
  -- before the cleanup job ran. Check capacity again before restoring access.
  if p_action = 'extend_days' and v_status = 'active' and v_assignment.id is not null and
      (v_assignment.released_at is not null or v_order.status::text = 'expired' or v_order.expires_at <= v_now) then
    v_account := coalesce(public.claim_order_inventory_seat(v_order, v_assignment.email_account_id),
      public.claim_order_inventory_seat(v_order));
    if v_account is null then return jsonb_build_object('code','ACCOUNT_UNAVAILABLE'); end if;
  end if;

  if p_action in ('cancel','expire') then
    update public.account_assignments set released_at = v_now where order_id = v_order.id and released_at is null;
    v_released := found;
    v_details := case when v_released then 'حُرر المقعد في المخزون.' end;
  end if;
  if p_action in ('cancel','expire','suspend','reset_device_lock','reset_stream_screen','reassign_account') then
    update public.service_reauth_sessions set closed_at = v_now where order_id = v_order.id and closed_at is null;
  end if;
  update public.orders set
    status = v_status::public.order_status, expires_at = v_expiry, updated_at = v_now,
    tracking_token = case when p_action in ('activate','extend_days','reassign_account')
      then coalesce(tracking_token, encode(gen_random_bytes(24), 'hex')) else tracking_token end,
    assignment_pending_at = case when p_action in ('cancel','expire','reassign_account')
      then null else assignment_pending_at end,
    active_login_window_until = case when p_action in ('cancel','expire','suspend','reset_stream_screen','reassign_account')
      then null else active_login_window_until end
  where id = v_order.id;

  perform public.record_customer_evidence(v_order.id, 'ADMIN_ACTION', v_title,
    nullif(concat_ws(' • ', v_details, case when nullif(btrim(p_reason), '') is not null
      then 'السبب: ' || left(btrim(p_reason), 1000) end), ''),
    p_created_at => v_now);
  return jsonb_build_object('code','OK','status',v_status,'expires_at',v_expiry,'released',v_released,'account_id',v_account);
end $$;

-- Preserve cancellation after scheduled expiry and lock orders before changing seats.
create or replace function public.reconcile_account_assignments()
returns table(released_slots integer,expired_orders integer) language plpgsql security definer set search_path=public as $$
begin
  return query
  with due as materialized (
    select id, status::text <> 'cancelled' and (expires_at < now() or status::text = 'expired') as expired
    from public.orders where expires_at < now() or status::text in ('expired','cancelled')
      or payment_status in ('cancelled','refunded')
    for update skip locked
  ), released as (
    update public.account_assignments aa set released_at = now()
    from due where aa.order_id = due.id and aa.released_at is null returning aa.id
  ), changed as (
    update public.orders o set status = 'expired', updated_at = now()
    from due where o.id = due.id and due.expired and o.status::text <> 'expired' returning o.id
  )
  select (select count(*)::integer from released), (select count(*)::integer from changed);
end $$;

-- Keep existing background jobs from undoing a terminal administrative action.
create or replace function public.revoke_salla_order(p_salla_order_id text,p_payment_status text)
returns table(order_id uuid,released boolean) language plpgsql security definer set search_path=public as $$
declare v_order_id uuid; v_released boolean:=false;
begin
  select id into v_order_id from public.orders where salla_order_id=p_salla_order_id for update;
  if v_order_id is null then return; end if;
  update public.account_assignments aa set released_at=now()
    where aa.order_id=v_order_id and aa.released_at is null;
  v_released:=found;
  update public.orders set payment_status=case when lower(p_payment_status)='refunded' then 'refunded' else 'cancelled' end,
    status=case when status::text='cancelled' then status else 'expired'::public.order_status end, updated_at=now() where id=v_order_id;
  insert into public.audit_logs(actor_type,action,entity_type,entity_id,metadata)
    values('system','salla_order_revoked','order',v_order_id,jsonb_build_object('payment_status',p_payment_status,'released',v_released));
  return query select v_order_id,v_released;
end $$;

create or replace function public.reclaim_expired_account_slots()
returns table(
  email_account_id uuid,
  mailbox_alias text,
  account_mode text,
  released_slots integer,
  active_slots integer
)
language plpgsql security definer set search_path = public as $$
begin
  return query
  with expired as (
    select aa.id as assignment_id, aa.email_account_id, aa.order_id
    from public.account_assignments aa
    join public.orders o on o.id = aa.order_id
    where aa.released_at is null and o.status::text <> 'cancelled'
      and (o.status = 'expired' or o.expires_at <= now())
    for update of o skip locked
  ),
  released as (
    update public.account_assignments aa
    set released_at = now()
    from expired e
    where aa.id = e.assignment_id
    returning e.email_account_id, e.order_id, aa.id
  ),
  expired_orders as (
    update public.orders o
    set status = 'expired'::text::public.order_status, updated_at = now()
    from released r
    where o.id = r.order_id
    returning o.id
  ),
  grouped as (
    select r.email_account_id, count(*)::integer as released_slots
    from released r group by r.email_account_id
  )
  , affected as (
    select ea.id, ea.mailbox_alias, ea.account_mode, g.released_slots,
      (select count(*)::integer from public.account_assignments current_assignment
        join public.orders active_order on active_order.id = current_assignment.order_id
        where current_assignment.email_account_id = ea.id and current_assignment.released_at is null
          and active_order.status::text not in ('expired','cancelled')
          and (active_order.expires_at is null or active_order.expires_at > now())
          and not exists (select 1 from released r where r.id = current_assignment.id)) as active_slots,
      (select min(r.id::text) from released r where r.email_account_id = ea.id) as event_id
    from grouped g join public.email_accounts ea on ea.id = g.email_account_id
  ),
  alerts as (
    insert into public.admin_notifications(dedupe_key, category, severity, title, message, source, entity_type, entity_id)
    select 'shared-rotation:' || a.event_id, 'inventory', 'warning',
      'توصية أمنية: تدوير كلمة مرور الحساب المشترك',
      a.mailbox_alias || ' • المقاعد النشطة: ' || a.active_slots,
      'inventory-shared-rotation', 'email_account', a.id
    from affected a where a.account_mode = 'shared' and a.active_slots > 0
    on conflict (dedupe_key) do nothing
  )
  select a.id, a.mailbox_alias, a.account_mode, a.released_slots, a.active_slots from affected a;
end $$;

create or replace function public.auto_replace_order_account(p_request_id uuid)
returns table(approved boolean, replacement_email_account_id uuid, reason text)
language plpgsql security definer set search_path = public as $$
declare
  v_request public.compensation_requests%rowtype;
  v_order public.orders%rowtype;
  v_old_account uuid;
  v_new_account uuid;
  v_previous_auto integer;
begin
  select * into v_request from public.compensation_requests where id = p_request_id for update;
  if not found then return query select false, null::uuid, 'request_not_found'::text; return; end if;
  select * into v_order from public.orders where id = v_request.order_id for update;
  if v_order.status::text in ('cancelled','suspended','expired') or v_order.payment_status <> 'paid'
    or (v_order.expires_at is not null and v_order.expires_at <= now()) then
    return query select false, null::uuid, 'order_inactive'::text;
    return;
  end if;
  select aa.email_account_id into v_old_account from public.account_assignments aa where aa.order_id = v_order.id for update;
  select count(*) into v_previous_auto from public.compensation_requests cr
    where cr.order_id = v_order.id and cr.review_mode = 'auto_approved' and cr.status = 'approved' and cr.id <> p_request_id;
  if v_request.review_mode <> 'auto_approved' or v_order.security_strikes > 0 or v_request.cumulative_strikes > 0 or v_previous_auto >= 2 then
    update public.compensation_requests set review_mode = 'manual_review', status = 'submitted' where id = p_request_id;
    return query select false, null::uuid, 'manual_review_required'::text; return;
  end if;
  select ea.id into v_new_account
  from public.email_accounts ea
  where ea.store_id = v_order.store_id
    and ea.service_type = v_order.service_type
    and ea.is_active and ea.archived_at is null
    and coalesce(ea.integrity_status, 'healthy') = 'healthy'
    and ea.id is distinct from v_old_account
    and (select count(*) from public.account_assignments aa where aa.email_account_id = ea.id and aa.released_at is null) < ea.max_slots
  order by ea.created_at asc for update of ea skip locked limit 1;
  if v_new_account is null then
    update public.compensation_requests set review_mode = 'manual_review', status = 'submitted' where id = p_request_id;
    return query select false, null::uuid, 'no_healthy_capacity'::text; return;
  end if;
  update public.email_accounts set integrity_status = 'review_required', integrity_alerted_at = now() where id = v_old_account;
  update public.account_assignments set email_account_id = v_new_account, assigned_at = now(), released_at = null where order_id = v_order.id;
  update public.compensation_requests set status = 'approved', old_email_account_id = v_old_account,
    replacement_email_account_id = v_new_account, reviewed_at = now() where id = p_request_id;
  insert into public.audit_logs(actor_type, action, entity_type, entity_id, metadata)
  values ('system', 'automatic_compensation', 'order', v_order.id,
    jsonb_build_object('request_id', p_request_id, 'old_account', v_old_account, 'replacement_account', v_new_account));
  return query select true, v_new_account, 'approved'::text;
end $$;

revoke all on function public.claim_order_inventory_seat(public.orders, uuid),
  public.admin_create_manual_order(jsonb, boolean, text),
  public.admin_order_lifecycle_action(text,text,uuid,text,integer,timestamptz,uuid) from public, anon, authenticated;
grant execute on function public.admin_create_manual_order(jsonb, boolean, text),
  public.admin_order_lifecycle_action(text,text,uuid,text,integer,timestamptz,uuid) to service_role;
