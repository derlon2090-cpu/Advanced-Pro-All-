alter table public.orders
  add column if not exists bound_stream_device_type text check (bound_stream_device_type in ('tv','apple','android','console')),
  add column if not exists bound_stream_device_name text,
  add column if not exists bound_stream_device_fingerprint text,
  add column if not exists bound_stream_at timestamptz,
  add column if not exists bound_stream_last_seen_at timestamptz,
  add column if not exists customer_screen_swaps_used integer not null default 0 check (customer_screen_swaps_used between 0 and 1);

create table if not exists public.crunchyroll_screen_swap_attempts (
  order_id uuid primary key references public.orders(id) on delete cascade,
  window_started_at timestamptz not null,
  failures integer not null
);
alter table public.crunchyroll_screen_swap_attempts enable row level security;
revoke all on public.crunchyroll_screen_swap_attempts from public, anon, authenticated;

create or replace function public.crunchyroll_seat(
  p_action text, p_order_id uuid, p_account_id uuid, p_token text, p_binding_hash text,
  p_category text default null, p_name text default null, p_fingerprint text default null,
  p_message_id uuid default null, p_owner_proof text default null, p_browser boolean default false
) returns jsonb language plpgsql security definer set search_path=public as $$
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
    where email_account_id=p_account_id and received_at>=session.started_at and expires_at>v_now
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

revoke all on function public.crunchyroll_seat(text,uuid,uuid,text,text,text,text,text,uuid,text,boolean) from public,anon,authenticated;
grant execute on function public.crunchyroll_seat(text,uuid,uuid,text,text,text,text,text,uuid,text,boolean) to service_role;

create or replace function public.detect_unknown_crunchyroll_screen(p_account_id uuid,p_fingerprint text,p_name text,p_message_id text)
returns void language plpgsql security definer set search_path=public as $$
declare matching integer; verified integer;
begin
  if p_fingerprint is null or not exists (
    select 1 from public.email_accounts where id=p_account_id and service_type='crunchyroll' and account_mode='shared'
      and max_slots=4 and is_active and archived_at is null
  ) then return; end if;
  select count(*),count(*) filter(where o.bound_stream_device_fingerprint=p_fingerprint) into verified,matching
  from public.account_assignments a join public.orders o on o.id=a.order_id
  where a.email_account_id=p_account_id and a.released_at is null and o.payment_status='paid'
    and o.status::text not in ('expired','failed','suspended_security') and (o.expires_at is null or o.expires_at>now())
    and o.bound_stream_device_fingerprint is not null;
  if verified=4 and matching=0 then
    insert into public.admin_notifications(dedupe_key,category,severity,title,message,source,entity_type,entity_id,action_tab,action_ref_id)
      values('crunchyroll-unknown-screen:'||p_account_id||':'||p_message_id,'security','critical',
        'رُصد وصف شاشة غير معتمد على حساب كرانشي رول مشترك',
        'جهاز الرسالة: '||p_name||' — الحساب: '||p_account_id,'crunchyroll_seat','email_account',p_account_id,'accounts',p_account_id::text)
      on conflict(dedupe_key) do nothing;
  end if;
end $$;
revoke all on function public.detect_unknown_crunchyroll_screen(uuid,text,text,text) from public,anon,authenticated;
grant execute on function public.detect_unknown_crunchyroll_screen(uuid,text,text,text) to service_role;
