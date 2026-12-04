begin;

alter table public.orders
  add column if not exists crunchyroll_locked_device_type text
    check (crunchyroll_locked_device_type in ('current_device','other_device')),
  add column if not exists crunchyroll_locked_device_label text,
  add column if not exists crunchyroll_locked_device_meta jsonb not null default '{}'::jsonb,
  add column if not exists crunchyroll_device_permanently_locked boolean not null default false,
  add column if not exists crunchyroll_locked_screen_fingerprint text;

-- Backfill seats with a verified screen. Never infer the original choice between
-- portal device and another viewing device from old rows.
update public.orders set
  crunchyroll_locked_device_type='other_device',
  crunchyroll_locked_device_label=coalesce(nullif(bound_stream_device_name,''),bound_stream_device_type),
  crunchyroll_locked_device_meta=jsonb_build_object(
    'category',bound_stream_device_type,'first_activated_at',
    coalesce(crunchyroll_approval_consumed_at,bound_stream_last_seen_at,updated_at),
    'reauth_count',0,'legacy_choice_inferred',true),
  crunchyroll_device_permanently_locked=true,
  crunchyroll_locked_screen_fingerprint=coalesce(bound_stream_device_fingerprint,
    crunchyroll_tv_reset_expected_fingerprint)
where service_type::text='crunchyroll' and bound_stream_device_type is not null
  and (bound_stream_device_fingerprint is not null
    or crunchyroll_tv_reset_expected_fingerprint is not null
    or crunchyroll_approval_consumed_at is not null)
  and crunchyroll_device_permanently_locked=false;

create or replace function public.guard_crunchyroll_permanent_device()
returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
  if old.crunchyroll_device_permanently_locked
    and new.crunchyroll_device_permanently_locked then
    if new.crunchyroll_locked_device_type is distinct from old.crunchyroll_locked_device_type
      or new.crunchyroll_locked_device_label is distinct from old.crunchyroll_locked_device_label
      or new.bound_stream_device_type is distinct from old.bound_stream_device_type then
      raise exception 'CRUNCHYROLL_DEVICE_PERMANENTLY_LOCKED';
    end if;
    if old.crunchyroll_locked_screen_fingerprint is not null
      and new.bound_stream_device_fingerprint is distinct from old.bound_stream_device_fingerprint
      and not (new.bound_stream_device_fingerprint is null
        and old.crunchyroll_tv_reset_count=0 and new.crunchyroll_tv_reset_count=1)
      and new.bound_stream_device_fingerprint is distinct from old.crunchyroll_locked_screen_fingerprint then
      raise exception 'CRUNCHYROLL_DEVICE_PERMANENTLY_LOCKED';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists guard_crunchyroll_permanent_device on public.orders;
create trigger guard_crunchyroll_permanent_device before update on public.orders
  for each row execute function public.guard_crunchyroll_permanent_device();

create or replace function public.consume_crunchyroll_approval_with_device(
  p_order_id uuid, p_account_id uuid, p_token text, p_binding_hash text,
  p_consent_text text, p_category text default null, p_name text default null,
  p_select_device boolean default false, p_choice text default null
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_order public.orders%rowtype;
  v_result jsonb;
  v_now timestamptz;
  v_label text;
begin
  perform pg_advisory_xact_lock(hashtextextended('crunchyroll-approval:' || p_order_id::text, 0));
  select * into v_order from public.orders where id=p_order_id and tracking_token=p_token for update;
  if not found or v_order.device_bind_token_hash is distinct from p_binding_hash
    or v_order.service_type::text is distinct from 'crunchyroll'
  then return jsonb_build_object('code','SEAT_UNAVAILABLE'); end if;
  if v_order.crunchyroll_device_permanently_locked then
    if p_select_device or p_choice is distinct from v_order.crunchyroll_locked_device_type
    then return jsonb_build_object('code','DEVICE_PERMANENTLY_LOCKED'); end if;
  elsif p_choice not in ('current_device','other_device') then
    return jsonb_build_object('code','DEVICE_CHOICE_REQUIRED');
  end if;
  v_result := public.consume_crunchyroll_approval_once(
    p_order_id,p_account_id,p_token,p_binding_hash,p_consent_text,
    p_category,p_name,p_select_device);
  if v_result->>'code'<>'OK' then return v_result; end if;
  v_now := clock_timestamp();
  if not v_order.crunchyroll_device_permanently_locked then
    select * into v_order from public.orders where id=p_order_id;
    v_label := coalesce(nullif(v_order.bound_stream_device_name,''),
      v_order.bound_stream_device_type,'جهاز المشاهدة');
    update public.orders set
      crunchyroll_locked_device_type=p_choice,
      crunchyroll_locked_device_label=left(v_label,100),
      crunchyroll_locked_device_meta=jsonb_strip_nulls(jsonb_build_object(
        'category',v_order.bound_stream_device_type,
        'portal_os',v_order.locked_os_name,
        'portal_browser',v_order.locked_browser_family,
        'first_activated_at',v_now,'reauth_count',0)),
      crunchyroll_device_permanently_locked=true,
      updated_at=v_now where id=p_order_id;
    insert into public.audit_logs(store_id,actor_type,action,entity_type,entity_id,metadata)
      values(v_order.store_id,'customer','crunchyroll_device_permanently_locked','order',p_order_id,
        jsonb_build_object('choice',p_choice,'label',v_label,'category',v_order.bound_stream_device_type,
          'device_binding_hash',p_binding_hash,'locked_at',v_now));
  end if;
  return v_result || jsonb_build_object('deviceLocked',true);
end $$;
revoke all on function public.consume_crunchyroll_approval_with_device(uuid,uuid,text,text,text,text,text,boolean,text)
  from public,anon,authenticated;
grant execute on function public.consume_crunchyroll_approval_with_device(uuid,uuid,text,text,text,text,text,boolean,text)
  to service_role;

create or replace function public.record_crunchyroll_locked_device_mail(
  p_order_id uuid, p_account_id uuid, p_token text, p_binding_hash text,
  p_message_id uuid, p_category text, p_fingerprint text,
  p_name text, p_os text, p_app text, p_location text
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_order public.orders%rowtype;
  v_mail public.crunchyroll_mailbox_messages%rowtype;
  v_meta jsonb;
  v_now timestamptz := clock_timestamp();
begin
  select * into v_order from public.orders where id=p_order_id and tracking_token=p_token for update;
  if not found or not v_order.crunchyroll_device_permanently_locked
    or v_order.device_bind_token_hash is distinct from p_binding_hash
    or not exists(select 1 from public.account_assignments where order_id=p_order_id
      and email_account_id=p_account_id and released_at is null)
  then return jsonb_build_object('code','SEAT_UNAVAILABLE'); end if;
  select * into v_mail from public.crunchyroll_mailbox_messages
    where id=p_message_id and email_account_id=p_account_id;
  if not found or v_mail.screen_category is distinct from p_category
    or v_mail.screen_fingerprint is distinct from p_fingerprint
    or p_category is distinct from v_order.bound_stream_device_type
    or p_fingerprint is null
    or p_fingerprint is distinct from v_order.bound_stream_device_fingerprint
    or (v_order.crunchyroll_locked_screen_fingerprint is not null
      and p_fingerprint is distinct from v_order.crunchyroll_locked_screen_fingerprint)
  then return jsonb_build_object('code','DEVICE_PERMANENTLY_LOCKED'); end if;
  v_meta := v_order.crunchyroll_locked_device_meta;
  if v_meta->>'first_message_id' is null then
    v_meta := v_meta || jsonb_strip_nulls(jsonb_build_object(
      'screen_name',left(p_name,100),'screen_os',left(p_os,100),
      'screen_app',left(p_app,100),'location',left(p_location,120),
      'first_message_id',p_message_id,'first_verified_at',v_mail.received_at));
  end if;
  if v_order.crunchyroll_tv_reset_at is not null
    and v_mail.received_at>=v_order.crunchyroll_tv_reset_at
    and v_meta->>'last_reauth_message_id' is distinct from p_message_id::text then
    v_meta := v_meta || jsonb_build_object(
      'reauth_count',coalesce((v_meta->>'reauth_count')::integer,0)+1,
      'last_reauth_message_id',p_message_id,'last_reauth_at',v_mail.received_at);
  end if;
  update public.orders set
    crunchyroll_locked_screen_fingerprint=coalesce(crunchyroll_locked_screen_fingerprint,p_fingerprint),
    crunchyroll_locked_device_meta=v_meta,updated_at=v_now where id=p_order_id;
  return jsonb_build_object('code','OK');
end $$;
revoke all on function public.record_crunchyroll_locked_device_mail(uuid,uuid,text,text,uuid,text,text,text,text,text,text)
  from public,anon,authenticated;
grant execute on function public.record_crunchyroll_locked_device_mail(uuid,uuid,text,text,uuid,text,text,text,text,text,text)
  to service_role;

create or replace function public.audit_crunchyroll_reset_rejection(
  p_order_id uuid, p_account_id uuid, p_token text, p_binding_hash text,
  p_message_id uuid
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare v_order public.orders%rowtype; v_mail public.crunchyroll_mailbox_messages%rowtype;
  v_mode text;
begin
  select * into v_order from public.orders where id=p_order_id and tracking_token=p_token;
  if not found or v_order.device_bind_token_hash is distinct from p_binding_hash
    or not v_order.crunchyroll_device_permanently_locked
    or v_order.crunchyroll_tv_reset_expected_fingerprint is null
    or not exists(select 1 from public.account_assignments where order_id=p_order_id
      and email_account_id=p_account_id and released_at is null)
  then return jsonb_build_object('code','SEAT_UNAVAILABLE'); end if;
  select * into v_mail from public.crunchyroll_mailbox_messages
    where id=p_message_id and email_account_id=p_account_id
      and received_at>=v_order.crunchyroll_tv_reset_at;
  if not found or (v_mail.screen_category='tv'
    and v_mail.screen_fingerprint=v_order.crunchyroll_tv_reset_expected_fingerprint)
  then return jsonb_build_object('code','MAIL_NOT_REJECTED'); end if;
  if exists(select 1 from public.audit_logs where entity_type='order' and entity_id=p_order_id
    and action='crunchyroll_reset_mail_rejected'
    and metadata->>'message_id'=p_message_id::text)
  then return jsonb_build_object('code','OK'); end if;
  select account_mode into v_mode from public.email_accounts where id=p_account_id;
  if v_mode='private' and v_mail.screen_fingerprint is not null
    and not exists(select 1 from public.account_assignments a join public.orders o on o.id=a.order_id
      where a.email_account_id=p_account_id and a.released_at is null and o.id<>p_order_id
        and o.bound_stream_device_fingerprint=v_mail.screen_fingerprint)
    and not exists(select 1 from public.customer_evidence_logs where order_id=p_order_id
      and source_ref='crunchyroll-tv-reset-mail:'||p_message_id::text and is_violation)
  then
    perform public.record_customer_evidence(p_order_id,'EXACT_SCREEN_MISMATCH',
      'حجب إعادة الدخول من شاشة مختلفة بعد التصفير',
      'رسالة دخول لا تطابق الشاشة المعتمدة نهائيًا',
      jsonb_build_object('expected_fingerprint',v_order.crunchyroll_tv_reset_expected_fingerprint,
        'attempted_fingerprint',v_mail.screen_fingerprint,'category',v_mail.screen_category),
      null,null,true,'crunchyroll-tv-reset-mail:'||p_message_id::text);
  end if;
  insert into public.audit_logs(store_id,actor_type,action,entity_type,entity_id,metadata)
    values(v_order.store_id,'system','crunchyroll_reset_mail_rejected','order',p_order_id,
      jsonb_build_object('message_id',p_message_id,'category',v_mail.screen_category,
        'fingerprint',v_mail.screen_fingerprint,
        'attribution',case when v_mode='private' then 'confirmed'
          else 'unconfirmed_shared_mailbox' end,
        'reason','device_or_location_mismatch'));
  return jsonb_build_object('code','OK');
end $$;
revoke all on function public.audit_crunchyroll_reset_rejection(uuid,uuid,text,text,uuid)
  from public,anon,authenticated;
grant execute on function public.audit_crunchyroll_reset_rejection(uuid,uuid,text,text,uuid)
  to service_role;

create or replace function public.admin_unlock_crunchyroll_device(
  p_order_id uuid, p_reason text
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare v_order public.orders%rowtype; v_now timestamptz := clock_timestamp();
begin
  if length(btrim(coalesce(p_reason,'')))<5 then return jsonb_build_object('code','REASON_REQUIRED'); end if;
  perform pg_advisory_xact_lock(hashtextextended('crunchyroll-approval:' || p_order_id::text, 0));
  select * into v_order from public.orders where id=p_order_id for update;
  if not found then return jsonb_build_object('code','ORDER_NOT_FOUND'); end if;
  if v_order.service_type::text is distinct from 'crunchyroll'
  then return jsonb_build_object('code','WRONG_SERVICE'); end if;
  if not v_order.crunchyroll_device_permanently_locked
  then return jsonb_build_object('code','DEVICE_NOT_LOCKED'); end if;
  update public.service_reauth_sessions set closed_at=v_now where order_id=p_order_id
    and service_type='crunchyroll' and closed_at is null;
  update public.orders set
    crunchyroll_device_permanently_locked=false,
    crunchyroll_locked_device_type=null,crunchyroll_locked_device_label=null,
    crunchyroll_locked_device_meta='{}'::jsonb,crunchyroll_locked_screen_fingerprint=null,
    bound_stream_device_type=null,bound_stream_device_name=null,
    bound_stream_device_fingerprint=null,bound_stream_last_seen_at=null,
    crunchyroll_tv_reset_expected_fingerprint=null,
    crunchyroll_tv_reset_count=0,crunchyroll_tv_reset_at=null,
    crunchyroll_approval_consumed_at=null,crunchyroll_approval_count=0,
    crunchyroll_approval_consent_text=null,crunchyroll_approval_device_hash=null,
    updated_at=v_now where id=p_order_id;
  insert into public.audit_logs(store_id,actor_type,action,entity_type,entity_id,metadata)
    values(v_order.store_id,'admin','crunchyroll_device_admin_unlocked','order',p_order_id,
      jsonb_build_object('reason',left(btrim(p_reason),1000),'previous_type',v_order.crunchyroll_locked_device_type,
        'previous_label',v_order.crunchyroll_locked_device_label,
        'previous_meta',v_order.crunchyroll_locked_device_meta,
        'previous_fingerprint',v_order.crunchyroll_locked_screen_fingerprint,
        'unlocked_at',v_now));
  return jsonb_build_object('code','OK');
end $$;
revoke all on function public.admin_unlock_crunchyroll_device(uuid,text)
  from public,anon,authenticated;
grant execute on function public.admin_unlock_crunchyroll_device(uuid,text) to service_role;

-- Accept every verified message within this order's active window, even when a newer
-- shared-mailbox message belongs to another customer.
create or replace function public.crunchyroll_seat(
  p_action text, p_order_id uuid, p_account_id uuid, p_token text, p_binding_hash text,
  p_category text default null, p_name text default null, p_fingerprint text default null,
  p_message_id uuid default null, p_owner_proof text default null, p_browser boolean default false
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  seat public.orders%rowtype;
  account public.email_accounts%rowtype;
  session public.service_reauth_sessions%rowtype;
  mail public.crunchyroll_mailbox_messages%rowtype;
  existing_mismatch public.customer_evidence_logs%rowtype;
  v_now timestamptz;
  v_code text;
  v_event text;
  v_ref text;
  v_name text;
  v_email text;
  v_phone text;
  v_state jsonb;
  v_violation boolean := false;
begin
  select * into account from public.email_accounts where id=p_account_id and is_active and archived_at is null for update;
  if not found then return jsonb_build_object('code','ORDER_PREPARING'); end if;
  select * into seat from public.orders where id=p_order_id and tracking_token=p_token for update;
  v_now := clock_timestamp();
  if not found or seat.device_bind_token_hash is null or seat.device_bind_token_hash is distinct from p_binding_hash
    or seat.acknowledged_at is null or seat.payment_status is distinct from 'paid'
    or seat.status::text not in ('active','delivered','no_security_action','security_action_required','awaiting_customer','follow_up_complete')
    or (seat.expires_at is not null and seat.expires_at <= v_now) or seat.cooldown_until > v_now
    or not exists (select 1 from public.account_assignments where order_id=p_order_id and email_account_id=p_account_id and released_at is null)
  then return jsonb_build_object('code','SEAT_UNAVAILABLE'); end if;

  if p_action='select' then
    if p_category is null or p_category not in ('tv','apple','android','console') then
      return jsonb_build_object('code','INVALID_SEAT_CATEGORY');
    end if;
    if seat.bound_stream_device_type is null then
      v_name := nullif(left(btrim(p_name),100),'');
      update public.orders set bound_stream_device_type=p_category,
        bound_stream_device_name=v_name,bound_stream_at=v_now where id=p_order_id returning * into seat;
      perform public.record_customer_evidence(p_order_id,'SEAT_DEVICE_SELECTED','اختيار وتأكيد جهاز المشاهدة للمقعد',
        'اختار العميل بنفسه تخصيص مقعده على: '||(case p_category when 'tv' then 'شاشة تلفاز ذكية'
          when 'apple' then 'أجهزة آبل' when 'android' then 'جوال / تابلت أندرويد' else 'جهاز ألعاب' end)
          ||coalesce(' — '||v_name,'')||' مع الإقرار بقصر الاستخدام على الجهاز وعدم مشاركة الحساب',
        jsonb_build_object('category',p_category,'name',v_name));
    elsif seat.bound_stream_device_type <> p_category then
      return jsonb_build_object('code','SEAT_ALREADY_SELECTED');
    end if;
  end if;
  if seat.bound_stream_device_type is null then return jsonb_build_object('code','SEAT_SELECTION_REQUIRED'); end if;
  v_state := jsonb_build_object('category',seat.bound_stream_device_type,'name',seat.bound_stream_device_name,
    'verified',seat.bound_stream_device_fingerprint is not null,'swaps_remaining',1-seat.customer_screen_swaps_used);

  select * into session from public.service_reauth_sessions
    where order_id=p_order_id and email_account_id=p_account_id and service_type='crunchyroll'
      and closed_at is null and expires_at>v_now and started_at>=seat.bound_stream_at
    order by started_at desc limit 1;
  if account.account_mode is distinct from 'private' and exists (
    select 1 from public.service_reauth_sessions s join public.account_assignments a on a.order_id=s.order_id
      and a.email_account_id=s.email_account_id and a.released_at is null
    where s.email_account_id=p_account_id and s.order_id<>p_order_id and s.service_type='crunchyroll'
      and s.expires_at>v_now and s.closed_at is null
  ) then
    return jsonb_build_object('code','REAUTH_BUSY','seat',v_state);
  end if;

  if p_action in ('select','start') then
    if session.id is null then
      if account.account_mode is distinct from 'private' and 3 <= (
        select count(*) from public.service_reauth_sessions where order_id=p_order_id and service_type='crunchyroll'
          and started_at>v_now-interval '24 hours'
      ) then return jsonb_build_object('code','REAUTH_LIMIT','seat',v_state); end if;
      insert into public.service_reauth_sessions(order_id,email_account_id,service_type,started_at,expires_at)
        values(p_order_id,p_account_id,'crunchyroll',v_now,v_now+interval '10 minutes') returning * into session;
    end if;
    return jsonb_build_object('code','OK','seat',v_state,'startedAt',session.started_at,'expiresAt',session.expires_at);
  end if;
  if session.id is null then return jsonb_build_object('code','REAUTH_REQUIRED'); end if;
  select * into mail from public.crunchyroll_mailbox_messages
    where email_account_id=p_account_id and received_at>=session.started_at and expires_at>v_now and id=p_message_id
    order by received_at desc,id desc limit 1;
  if mail.id is null or mail.id is distinct from p_message_id then return jsonb_build_object('code','MAIL_CHANGED'); end if;

  -- A message matching another active seat is never attributed to this order.
  if p_fingerprint is not null and exists (
    select 1 from public.account_assignments a join public.orders o on o.id=a.order_id
    where a.email_account_id=p_account_id and a.released_at is null and o.id<>p_order_id
      and o.payment_status='paid' and (o.expires_at is null or o.expires_at>v_now)
      and o.bound_stream_device_fingerprint=p_fingerprint
  ) then return jsonb_build_object('code','SCREEN_UNVERIFIED'); end if;

  v_ref := 'crunchyroll-mail:'||mail.id::text;
  if p_browser then
    v_code := case when seat.bound_stream_device_fingerprint is null then 'STREAM_DEVICE_CATEGORY_MISMATCH' else 'EXACT_SCREEN_MISMATCH' end;
  elsif p_category is null then
    return jsonb_build_object('code','SCREEN_UNVERIFIED');
  elsif p_category <> seat.bound_stream_device_type then
    v_code := case when seat.bound_stream_device_fingerprint is null then 'STREAM_DEVICE_CATEGORY_MISMATCH' else 'EXACT_SCREEN_MISMATCH' end;
  elsif p_fingerprint is null then
    return jsonb_build_object('code','SCREEN_UNVERIFIED');
  elsif seat.bound_stream_device_fingerprint is not null and seat.bound_stream_device_fingerprint <> p_fingerprint then
    v_code := 'EXACT_SCREEN_MISMATCH';
  end if;

  if p_action='swap' and seat.crunchyroll_device_permanently_locked then return jsonb_build_object('code','DEVICE_PERMANENTLY_LOCKED'); end if;
  if p_action='swap' then
    if seat.customer_screen_swaps_used<>0 then return jsonb_build_object('code','SCREEN_SWAP_USED'); end if;
    select * into existing_mismatch from public.customer_evidence_logs
      where order_id=p_order_id and source_ref=v_ref and is_violation limit 1;
    if v_code is null or not found or p_fingerprint is null or p_browser then
      return jsonb_build_object('code','SCREEN_SWAP_UNAVAILABLE');
    end if;
    if exists (select 1 from public.crunchyroll_screen_swap_attempts where order_id=p_order_id
      and failures>=5 and window_started_at>v_now-interval '15 minutes') then
      return jsonb_build_object('code','SCREEN_SWAP_RATE_LIMIT');
    end if;
    select coalesce(nullif(btrim(seat.customer_email),''),nullif(btrim(c.email),''))
      into v_email from public.orders o left join public.customers c on c.id=o.customer_id where o.id=p_order_id;
    v_phone := regexp_replace(translate(coalesce(seat.customer_phone,''),'٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹','01234567890123456789'),'[^0-9]','','g');
    if not (coalesce(lower(v_email)=lower(p_owner_proof),false)
      or coalesce(length(v_phone)>=4 and right(v_phone,4)=p_owner_proof,false)) then
      insert into public.crunchyroll_screen_swap_attempts as attempts values(p_order_id,v_now,1)
      on conflict (order_id) do update set
        failures=case when attempts.window_started_at<=v_now-interval '15 minutes' then 1 else attempts.failures+1 end,
        window_started_at=case when attempts.window_started_at<=v_now-interval '15 minutes' then v_now else attempts.window_started_at end;
      return jsonb_build_object('code','SCREEN_OWNER_PROOF_INVALID');
    end if;
    update public.orders set bound_stream_device_type=p_category,bound_stream_device_name=p_name,
      bound_stream_device_fingerprint=p_fingerprint,bound_stream_last_seen_at=v_now,customer_screen_swaps_used=1 where id=p_order_id;
    perform public.record_customer_evidence(p_order_id,'STREAM_SCREEN_SWAPPED','نقل مقعد المشاهدة بعد التحقق من الطلب',
      'تم نقل مقعد المشاهدة إلى '||p_name,jsonb_build_object('previous',seat.bound_stream_device_name,'name',p_name,'category',p_category),
      null,null,false,v_ref);
    return jsonb_build_object('code','OK');
  end if;
  if p_action <> 'check' then return jsonb_build_object('code','SEAT_UNAVAILABLE'); end if;

  if v_code is not null then
    v_name := coalesce(seat.bound_stream_device_name,case seat.bound_stream_device_type
      when 'tv' then 'شاشة تلفاز ذكية' when 'apple' then 'أجهزة آبل'
      when 'android' then 'جوال / تابلت أندرويد' else 'جهاز ألعاب' end);
    if not exists (select 1 from public.customer_evidence_logs where order_id=p_order_id and source_ref=v_ref and is_violation) then
      v_violation := true;
      perform public.record_customer_evidence(p_order_id,v_code,'حجب موافقة جهاز المشاهدة',
        'حُجبت محاولة دخول من ('||coalesce(p_name,'جهاز غير معروف')||') لأن المقعد مخصص لـ ('||v_name||')',
        jsonb_build_object('approved',v_name,'attempted',p_name,'category',p_category),null,null,true,v_ref);
      if 2 <= (select count(*) from public.customer_evidence_logs where order_id=p_order_id and is_violation
        and event_type in ('EXACT_SCREEN_MISMATCH','STREAM_DEVICE_CATEGORY_MISMATCH')) then
        insert into public.admin_notifications(dedupe_key,category,severity,title,message,source,entity_type,entity_id,action_tab,action_ref_id)
          values('dossier-risk:'||p_order_id,'security','critical','تكررت محاولات الدخول من شاشة مختلفة',
            'رُفضت محاولة أخرى على الطلب #'||seat.order_number,'crunchyroll_seat','order',p_order_id,'dossiers',p_order_id::text)
          on conflict(dedupe_key) do update set title=excluded.title,message=excluded.message,is_read=false,read_at=null,updated_at=v_now;
      end if;
    end if;
    return jsonb_build_object('code',v_code,'approved_screen',v_name,'attempted_screen',p_name,
      'can_swap_screen',seat.customer_screen_swaps_used=0 and p_fingerprint is not null and not p_browser,
      'screen_swap_used',seat.customer_screen_swaps_used=1,'attempt_id',mail.id,'recorded_violation',v_violation);
  end if;

  if seat.bound_stream_device_fingerprint is null then
    update public.orders set bound_stream_device_fingerprint=p_fingerprint,bound_stream_device_name=p_name,
      bound_stream_last_seen_at=mail.received_at where id=p_order_id;
    perform public.record_customer_evidence(p_order_id,'STREAM_SCREEN_BOUND','اعتماد وصف شاشة المشاهدة',
      'تم اعتماد شاشة المشاهدة من بيانات رسالة كرانشي رول: '||p_name,
      jsonb_build_object('name',p_name,'category',p_category),null,null,false,v_ref);
  else
    update public.orders set bound_stream_last_seen_at=mail.received_at
      where id=p_order_id and (bound_stream_last_seen_at is null or bound_stream_last_seen_at<mail.received_at);
  end if;
  return jsonb_build_object('code','OK','seat',v_state||jsonb_build_object('name',p_name,'verified',true));
end $$;

create or replace function public.crunchyroll_tv_reset_screen_check(
  p_order_id uuid, p_account_id uuid, p_token text, p_binding_hash text,
  p_message_id uuid, p_fingerprint text, p_name text, p_category text
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_order public.orders%rowtype;
  v_account public.email_accounts%rowtype;
  v_session public.service_reauth_sessions%rowtype;
  v_message public.crunchyroll_mailbox_messages%rowtype;
  v_now timestamptz := clock_timestamp();
  v_ref text;
  v_recorded boolean := false;
begin
  select * into v_account from public.email_accounts where id=p_account_id for update;
  if not found then return jsonb_build_object('code','SEAT_UNAVAILABLE'); end if;
  select * into v_order from public.orders where id=p_order_id and tracking_token=p_token for update;
  if not found or v_order.device_bind_token_hash is distinct from p_binding_hash
    or v_order.crunchyroll_tv_reset_count<>1
    or v_order.crunchyroll_tv_reset_expected_fingerprint is null
    or v_order.bound_stream_device_type is distinct from 'tv'
    or not exists (select 1 from public.account_assignments
      where order_id=p_order_id and email_account_id=p_account_id and released_at is null)
  then return jsonb_build_object('code','SEAT_UNAVAILABLE'); end if;
  select * into v_session from public.service_reauth_sessions
    where order_id=p_order_id and email_account_id=p_account_id
      and service_type='crunchyroll' and closed_at is null and expires_at>v_now
      and started_at>=v_order.crunchyroll_tv_reset_at
    order by started_at desc limit 1;
  if not found then return jsonb_build_object('code','REAUTH_REQUIRED'); end if;
  select * into v_message from public.crunchyroll_mailbox_messages
    where email_account_id=p_account_id and received_at>=v_session.started_at
      and expires_at>v_now and id=p_message_id order by received_at desc,id desc limit 1;
  if not found or v_message.id is distinct from p_message_id
  then return jsonb_build_object('code','MAIL_CHANGED'); end if;
  if p_fingerprint is null
  then return jsonb_build_object('code','SCREEN_UNVERIFIED'); end if;
  if p_category='tv' and p_fingerprint=v_order.crunchyroll_tv_reset_expected_fingerprint
  then return jsonb_build_object('code','MATCH'); end if;

  -- A shared mailbox message can belong to another subscriber. Reject it
  -- without attributing a violation unless ownership is certain.
  if v_account.account_mode is distinct from 'private' or exists (
    select 1 from public.account_assignments a join public.orders o on o.id=a.order_id
    where a.email_account_id=p_account_id and a.released_at is null and o.id<>p_order_id
      and o.bound_stream_device_fingerprint=p_fingerprint
  ) then return jsonb_build_object('code','SCREEN_UNVERIFIED'); end if;

  v_ref := 'crunchyroll-tv-reset-mail:'||p_message_id::text;
  if not exists (select 1 from public.customer_evidence_logs
    where order_id=p_order_id and source_ref=v_ref and is_violation) then
    perform public.record_customer_evidence(p_order_id,'EXACT_SCREEN_MISMATCH',
      'حجب إعادة الدخول من شاشة مختلفة بعد التصفير',
      'رسالة دخول شاشة مختلفة عن الشاشة الموثّقة قبل التصفير: '||coalesce(left(p_name,100),'شاشة غير معروفة'),
      jsonb_build_object('expected_fingerprint',v_order.crunchyroll_tv_reset_expected_fingerprint,
        'attempted_fingerprint',p_fingerprint,'attempted_name',left(p_name,100),
        'category',p_category),null,null,true,v_ref);
    v_recorded := true;
  end if;
  return jsonb_build_object('code','EXACT_SCREEN_MISMATCH',
    'approved_screen',coalesce(v_order.bound_stream_device_name,'شاشة التلفاز الموثّقة'),
    'attempted_screen',left(p_name,100),'recorded_violation',v_recorded,
    'can_swap_screen',false,'screen_swap_used',true,'attempt_id',p_message_id);
end $$;

revoke all on function public.crunchyroll_seat(text,uuid,uuid,text,text,text,text,text,uuid,text,boolean)
  from public,anon,authenticated;
grant execute on function public.crunchyroll_seat(text,uuid,uuid,text,text,text,text,text,uuid,text,boolean)
  to service_role;
revoke all on function public.crunchyroll_tv_reset_screen_check(uuid,uuid,text,text,uuid,text,text,text)
  from public,anon,authenticated;
grant execute on function public.crunchyroll_tv_reset_screen_check(uuid,uuid,text,text,uuid,text,text,text)
  to service_role;

create or replace function public.protect_crunchyroll_consent_audit()
returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
  if old.action in ('crunchyroll_vault_consent','crunchyroll_approval_consumed',
    'crunchyroll_approval_recovered','tv_seat_self_reset','tv_reset_zero_message_recovery',
    'crunchyroll_device_permanently_locked','crunchyroll_device_admin_unlocked',
    'crunchyroll_reset_mail_rejected') then
    raise exception 'Crunchyroll consent audit records are immutable';
  end if;
  if tg_op='UPDATE' then return new; end if;
  return old;
end $$;

commit;
