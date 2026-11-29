
-- Persist order audit entries and reconcile counters without changing historical evidence.
create index if not exists customer_evidence_audit_source_idx
  on public.customer_evidence_logs (source_ref) where source_ref like 'audit_logs:%';
create index if not exists audit_logs_order_timeline_idx
  on public.audit_logs (entity_id, created_at, id) where entity_type = 'order';

create or replace function public.record_customer_evidence(
  p_order_id uuid, p_event_type text, p_title text, p_details text default null,
  p_device_info jsonb default '{}'::jsonb, p_ip text default null,
  p_country text default null, p_is_violation boolean default false,
  p_source_ref text default null, p_created_at timestamptz default now()
) returns bigint language plpgsql security definer set search_path=public as $$
declare v_order public.orders%rowtype; v_name text; v_id bigint; v_portal text;
begin
  select * into v_order from public.orders where id=p_order_id;
  if not found then return null; end if;
  select c.name into v_name from public.customers c where c.id=v_order.customer_id;
  v_portal := case
    when lower(coalesce(v_order.service_type::text,'')) like '%chatgpt%' then 'gpt'
    when lower(coalesce(v_order.service_type::text,'')) like '%crunch%' then 'anime'
    else 'home' end;
  insert into public.customer_evidence_logs(
    order_id,order_number,customer_name,customer_phone,customer_email,portal,event_type,
    event_title_ar,event_details_ar,device_info,ip_address,country,is_violation,source_ref,created_at
  ) values (
    v_order.id,v_order.order_number,coalesce(nullif(v_name,''),'عميل أدفانسد برو'),v_order.customer_phone,
    v_order.customer_email,v_portal,left(p_event_type,80),left(p_title,240),left(p_details,2000),
    coalesce(p_device_info,'{}'::jsonb),left(p_ip,128),left(p_country,100),coalesce(p_is_violation,false),
    left(p_source_ref,200),coalesce(p_created_at,now())
  ) returning id into v_id;
  return v_id;
end $$;
alter table public.device_access_events add column if not exists ip_address inet;

create or replace function public.capture_device_evidence()
returns trigger language plpgsql security definer set search_path=public as $$
declare v_type text; v_title text; v_violation boolean;
begin
  v_violation := new.decision like 'blocked_%';
  v_type := case when new.decision like '%reset%' then 'DEVICE_RESET_USED'
    when v_violation then 'DEVICE_MISMATCH_BLOCKED' else 'DEVICE_BOUND' end;
  v_title := case when v_type='DEVICE_RESET_USED' then 'استخدام فرصة نقل الجهاز'
    when v_violation then 'محاولة دخول من جهاز أو متصفح غير موثّق'
    else 'توثيق أو استخدام الجهاز المعتمد' end;
  perform public.record_customer_evidence(new.order_id,v_type,v_title,
    'قرار نظام حماية الجهاز: '||new.decision,
    jsonb_build_object('device_name',new.device_name,'physical_hash',new.physical_core_hash,
      'browser_hash',new.browser_dna_hash,'confidence',new.confidence,'city',new.city_name),
    host(new.ip_address),new.country_code,v_violation,'device_access_events:'||new.id,new.occurred_at);
  return new;
end $$;
create or replace function public.order_audit_is_violation(p_action text)
returns boolean language sql immutable set search_path = '' as $$
  select p_action in ('auto_security_strike', 'confirmed_device_abuse', 'critical_blocked_strike',
    'compensation_rejected_with_strike', 'chatgpt_totp_browser_blocked', 'self_referral_blocked',
    'security_cooldown_started', 'approval_rate_limit_blocked', 'verification_code_rate_limit_blocked');
$$;

create or replace function public.store_order_audit_evidence(p_audit public.audit_logs)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_action text := p_audit.action;
  v_reason text := nullif(p_audit.metadata->>'reason', '');
  v_title text;
  v_type text;
  v_violation boolean;
  v_source text := 'audit_logs:' || p_audit.id;
begin
  if p_audit.entity_type <> 'order' or p_audit.entity_id is null
    or exists (select 1 from public.customer_evidence_logs e where e.source_ref like 'audit_logs:%' and e.source_ref = v_source)
  then return; end if;

  v_violation := public.order_audit_is_violation(v_action);
  v_title := case
    when v_reason = 'DEVICE_MISMATCH' then 'محاولة دخول من جهاز أو متصفح غير موثّق'
    when v_reason = 'BROWSER_LOGIN_BLOCKED' or v_action = 'chatgpt_totp_browser_blocked' then 'محاولة دخول من متصفح غير معتمد'
    when v_reason = 'DUPLICATE_COMPENSATION_EVIDENCE' then 'رُصد تكرار صورة إثبات التعويض'
    when v_action = 'compensation_rejected_with_strike' then 'رُفض طلب التعويض وسُجّلت مخالفة'
    when v_action = 'self_referral_blocked' then 'حظر إحالة ذاتية'
    when v_action = 'security_cooldown_started' then 'تفعيل تجميد أمني مؤقت'
    when v_action = 'security_cooldown_unlocked' then 'رفع التجميد الأمني من الإدارة'
    when v_action in ('approval_rate_limit_blocked','verification_code_rate_limit_blocked') then 'تجاوز حد طلب الموافقات أو رموز التحقق'
    when v_violation then 'تسجيل مخالفة أمنية على الطلب'
    when v_action in ('customer_device_reset','device_reset','strict_browser_device_reset') then 'إعادة تعيين الجهاز الموثّق'
    when v_action = 'chatgpt_2fa_requested' then 'طلب رمز تحقق ثنائي'
    when v_action in ('automatic_compensation','compensation_approved') then 'اعتماد التعويض'
    when v_action = 'salla_order_revoked' then 'إلغاء صلاحية الطلب من سلة'
    when v_action = 'renewal_whatsapp_copied' then 'نسخ تذكير التجديد للواتساب'
    else 'حدث مسجّل في سجل التدقيق' end;

  v_type := case
    when v_action = 'customer_device_reset' then 'DEVICE_RESET_USED'
    when v_action = 'auto_security_strike' and v_reason in ('DEVICE_MISMATCH','BROWSER_LOGIN_BLOCKED','DUPLICATE_COMPENSATION_EVIDENCE') then v_reason
    else upper(v_action) end;
  perform public.record_customer_evidence(p_audit.entity_id,v_type,v_title,
    concat_ws(' · ', v_action, v_reason,
      case when p_audit.metadata ? 'cooldown_until' and p_audit.metadata->>'cooldown_until' is not null
        then 'التجميد حتى ' || (p_audit.metadata->>'cooldown_until') end),
    p_audit.metadata,coalesce(p_audit.metadata->>'ip',p_audit.metadata->>'ip_address'),
    coalesce(p_audit.metadata->>'country',p_audit.metadata->>'country_code'),
    v_violation,v_source,p_audit.created_at);
end $$;

create or replace function public.capture_audit_evidence()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  perform public.store_order_audit_evidence(new);
  return new;
end $$;

create or replace function public.store_missing_order_strikes(
  p_order public.orders, p_missing integer, p_source text, p_occurred_at timestamptz
) returns void language plpgsql security definer set search_path = public as $$
declare
  v_number integer;
  v_source text;
begin
  for v_number in 1..p_missing loop
    v_source := p_source || ':' || v_number;
    if not exists (select 1 from public.customer_evidence_logs where order_id = p_order.id and source_ref = v_source) then
      perform public.record_customer_evidence(p_order.id,'ORDER_STRIKE_RECONCILED','مخالفة مسجّلة في عدّاد الطلب',
        case when p_occurred_at is null then 'سجل مستعاد من عدّاد الطلب. وقت المخالفة وتفاصيلها الأصلية غير متاحة.'
          else 'سُجّلت زيادة في عدّاد مخالفات الطلب. تفاصيل المحاولة غير متاحة.' end,
        jsonb_strip_nulls(jsonb_build_object('recorded_strikes',p_order.security_strikes,
          'registered_device',p_order.locked_device_name,'registered_country',p_order.registered_country_code,
          'occurred_at_unknown',p_occurred_at is null)),null,null,true,v_source,coalesce(p_occurred_at,now()));
    end if;
  end loop;
end $$;

create or replace function public.reconcile_order_strike_evidence()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_previous integer := 0;
  v_covered integer := 0;
begin
  if tg_op = 'UPDATE' then v_previous := coalesce(old.security_strikes,0); end if;
  if coalesce(new.security_strikes,0) <= v_previous then return new; end if;

  select count(*)::integer into v_covered
  from public.audit_logs a
  where a.entity_type = 'order' and a.entity_id = new.id
    and a.xmin::text::bigint = mod(txid_current(), 4294967296)
    and (case when a.metadata->>'strike' ~ '^[0-9]{1,9}$'
      then (a.metadata->>'strike')::integer > v_previous and (a.metadata->>'strike')::integer <= new.security_strikes
      else a.action = 'compensation_rejected_with_strike' end)
    and a.action in ('auto_security_strike','confirmed_device_abuse','critical_blocked_strike','compensation_rejected_with_strike');

  if new.security_strikes - v_previous > v_covered then
    perform public.store_missing_order_strikes(new,new.security_strikes-v_previous-v_covered,
      'orders:strike:' || txid_current() || ':' || v_previous || ':' || new.security_strikes, statement_timestamp());
  end if;
  return new;
end $$;

drop trigger if exists reconcile_order_strike_evidence on public.orders;
create constraint trigger reconcile_order_strike_evidence
after insert or update of security_strikes on public.orders deferrable initially deferred for each row
when (new.security_strikes > 0)
execute function public.reconcile_order_strike_evidence();

create or replace function public.notify_high_risk_dossier()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_count integer;
begin
  if not new.is_violation or current_setting('advpro.evidence_backfill',true) = 'on' then return new; end if;
  select coalesce(security_strikes,0) into v_count from public.orders where id = new.order_id;
  if v_count < 2 then
    select count(*)::integer into v_count from public.customer_evidence_logs e
      where e.order_id=new.order_id and e.is_violation and coalesce(e.source_ref,'') not like 'audit_logs:%';
  end if;
  if v_count >= 2 then
    insert into public.admin_notifications(dedupe_key,category,severity,title,message,source,entity_type,entity_id,action_tab,action_ref_id,is_read,read_at,updated_at)
    values('dossier-risk:'||new.order_id,'security','critical','عميل مصنف: مخالف موثّق',
      'الطلب #'||new.order_number||' تجاوز حد المخالفات الموثقة. افتح ملف الأدلة للمراجعة.',
      'customer_evidence','order',new.order_id,'dossiers',new.order_id,false,null,now())
    on conflict(dedupe_key) do update set message=excluded.message,severity='critical',is_read=false,read_at=null,updated_at=now();
  end if;
  return new;
end $$;

-- This fires once as the order-scoped verification cooldown starts, rather than
-- recording every request received during the same cooldown.
create or replace function public.capture_verification_burst_evidence()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.audit_logs(actor_type,action,entity_type,entity_id,metadata)
  values('system','verification_code_rate_limit_blocked','order',new.order_id,
    jsonb_build_object('reason','RATE_BURST_COOLDOWN','cooldown_until',new.cooldown_until));
  return new;
end $$;

drop trigger if exists capture_verification_burst_evidence on public.order_verification_bursts;
create trigger capture_verification_burst_evidence after update of cooldown_until on public.order_verification_bursts
for each row when (new.cooldown_until is not null and old.cooldown_until is distinct from new.cooldown_until)
execute function public.capture_verification_burst_evidence();

-- A generic counter entry can be superseded by an existing detailed audit at read time.
-- Backfill only orders whose known strike count exceeds all captured violations.
do $$
declare
  v_audit public.audit_logs;
  v_order public.orders;
  v_missing integer;
begin
  perform set_config('advpro.evidence_backfill','on',true);
  for v_audit in
    select a.* from public.audit_logs a join public.orders o on o.id = a.entity_id
    where a.entity_type = 'order'
      and not exists (select 1 from public.customer_evidence_logs e
        where e.source_ref like 'audit_logs:%' and e.source_ref = 'audit_logs:' || a.id)
  loop
    perform public.store_order_audit_evidence(v_audit);
  end loop;

  for v_order in select * from public.orders where security_strikes > 0 loop
    select v_order.security_strikes - count(*)::integer into v_missing
    from public.customer_evidence_logs e left join public.audit_logs a on e.source_ref = 'audit_logs:' || a.id
    where e.order_id = v_order.id and e.is_violation and (
      a.id is null or (public.order_audit_is_violation(a.action)
        and not (a.action = 'chatgpt_totp_browser_blocked' and exists (
          select 1 from public.audit_logs counterpart
          where counterpart.entity_type='order' and counterpart.entity_id=a.entity_id
            and counterpart.action='auto_security_strike'
            and counterpart.metadata->>'source_alert_id'=a.metadata->>'source_alert_id'
        ))
        and not (a.action = 'auto_security_strike' and exists (
          select 1 from public.customer_evidence_logs counterpart
          where counterpart.order_id=e.order_id and counterpart.is_violation and (
            counterpart.source_ref = a.metadata->>'evidence_source_ref'
            or counterpart.source_ref = 'device_access_events:' || (a.metadata->>'device_access_event_id')
            or (a.metadata ? 'decision' and not a.metadata ? 'device_access_event_id'
                and counterpart.source_ref like 'device_access_events:%'
                and right(counterpart.event_details_ar,length(a.metadata->>'decision')) = a.metadata->>'decision'
                and abs(extract(epoch from (counterpart.created_at - a.created_at))) < 10)
          )
        ))
      ));

    if v_missing > 0 then
      perform public.store_missing_order_strikes(v_order,v_missing,'orders:historical-strike',null);
    end if;
  end loop;
end $$;

revoke all on function public.store_order_audit_evidence(public.audit_logs),
  public.store_missing_order_strikes(public.orders,integer,text,timestamptz),
  public.reconcile_order_strike_evidence(), public.order_audit_is_violation(text), public.capture_verification_burst_evidence()
from public, anon, authenticated;
