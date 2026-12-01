begin;

-- Keep this policy migration self-contained when older installations recorded
-- the security migration manually rather than through Supabase history.
alter table public.public_lookup_limits
  add column if not exists window_started_at timestamptz,
  add column if not exists distinct_order_hashes jsonb not null default '[]'::jsonb;

-- Mobile-network IP and geolocation changes are observation-only. Reclassify
-- any historical automatic strikes that explicitly used those signals.
with geo_strikes as (
  select entity_id as order_id, count(*)::integer as strike_count
  from public.audit_logs
  where entity_type = 'order' and action = 'auto_security_strike'
    and (metadata->>'reason' in ('GEO_MISMATCH', 'IP_MISMATCH', 'LOCATION_MISMATCH')
      or metadata->>'decision' = 'blocked_geo_drift')
    and coalesce(metadata->>'reclassified_non_violation', 'false') <> 'true'
  group by entity_id
)
update public.orders as target set
  security_strikes = greatest(0, coalesce(target.security_strikes, 0) - geo_strikes.strike_count),
  cooldown_until = case
    when greatest(0, coalesce(target.security_strikes, 0) - geo_strikes.strike_count) < 2 then null
    else target.cooldown_until end,
  updated_at = now()
from geo_strikes where target.id = geo_strikes.order_id;

update public.audit_logs set metadata = metadata || jsonb_build_object(
  'reclassified_non_violation', true,
  'reclassified_reason', 'network_location_changes_are_observation_only',
  'reclassified_at', now()
)
where entity_type = 'order' and action = 'auto_security_strike'
  and (metadata->>'reason' in ('GEO_MISMATCH', 'IP_MISMATCH', 'LOCATION_MISMATCH')
    or metadata->>'decision' = 'blocked_geo_drift')
  and coalesce(metadata->>'reclassified_non_violation', 'false') <> 'true';

update public.customer_evidence_logs set
  event_type = 'NETWORK_CHANGE_OBSERVED',
  event_title_ar = 'تغيّر شبكة الاتصال — للمراجعة فقط',
  is_violation = false
where source_ref like 'audit_logs:%' and is_violation = true and exists (
  select 1 from public.audit_logs a
  where 'audit_logs:' || a.id = customer_evidence_logs.source_ref
    and a.metadata->>'reclassified_non_violation' = 'true'
);

-- Evidence remains available to administrators, but it is a violation only for
-- a confirmed hardware change after the single global reset was consumed.
create or replace function public.capture_device_evidence()
returns trigger language plpgsql security definer set search_path=public as $$
declare v_type text; v_title text; v_violation boolean; v_reset_used integer;
begin
  select coalesce(customer_device_resets_used,0) into v_reset_used
    from public.orders where id=new.order_id;
  v_violation := new.decision='blocked_strict_hardware' and coalesce(v_reset_used,0)>=1;
  v_type := case when new.decision like '%reset%' then 'DEVICE_RESET_USED'
    when new.decision like 'blocked_%' then 'DEVICE_MISMATCH_BLOCKED' else 'DEVICE_BOUND' end;
  v_title := case
    when new.decision='customer_device_reset' then 'استخدام فرصة نقل الجهاز الوحيدة 1/1'
    when v_type='DEVICE_RESET_USED' then 'استخدام فرصة نقل الجهاز'
    when v_violation then 'محاولة دخول مؤكدة من جهاز مختلف بعد استهلاك النقل'
    when new.decision like 'blocked_%' then 'تعذّر توثيق الجهاز — للمراجعة فقط'
    else 'توثيق أو استخدام الجهاز المعتمد' end;
  perform public.record_customer_evidence(new.order_id,v_type,v_title,
    'قرار نظام حماية الجهاز: '||new.decision,
    jsonb_build_object('device_name',new.device_name,'physical_hash',new.physical_core_hash,
      'browser_hash',new.browser_dna_hash,'confidence',new.confidence,'city',new.city_name),
    host(new.ip_address),new.country_code,v_violation,'device_access_events:'||new.id,new.occurred_at);
  return new;
end $$;

create or replace function public.capture_audit_evidence()
returns trigger language plpgsql security definer set search_path=public as $$
declare v_type text; v_title text; v_violation boolean;
begin
  if new.entity_type<>'order' or new.entity_id is null then return new; end if;
  v_type := case
    when new.action like '%browser%block%' then 'BROWSER_LOGIN_BLOCKED'
    when new.action like '%2fa%' or new.action like '%totp%' then '2FA_REQUESTED'
    when new.action like '%cooldown%' or new.action like '%strike%' or new.action='confirmed_device_abuse' then 'STRIKE_COOLDOWN'
    when new.action like '%reset%' then 'DEVICE_RESET_USED' else null end;
  if v_type is null then return new; end if;
  v_violation := new.action='auto_security_strike'
    and new.metadata->>'reason' in ('DEVICE_MISMATCH','ORDER_ENUMERATION_ATTACK');
  v_title := case
    when v_violation then 'مخالفة أمنية مؤكدة'
    when v_type='BROWSER_LOGIN_BLOCKED' then 'استخدام متصفح بدل التطبيق — للمراجعة فقط'
    when v_type='2FA_REQUESTED' then 'طلب رمز تحقق ثنائي'
    when v_type='STRIKE_COOLDOWN' then 'إجراء حماية — للمراجعة فقط'
    else 'إعادة تعيين الجهاز' end;
  perform public.record_customer_evidence(new.entity_id,v_type,v_title,
    'حدث أمني موثّق: '||new.action,new.metadata,new.metadata->>'ip',new.metadata->>'country',v_violation,
    'audit_logs:'||new.id,new.created_at);
  return new;
end $$;

-- More than ten distinct guesses inside five minutes blocks the source. IP is
-- used only as a rate-limit key here, never as device identity or a violation.
create or replace function public.check_order_enumeration_limit(
  p_key_hash text,
  p_order_hash text
) returns table(allowed boolean, blocked_until timestamptz, distinct_count integer)
language plpgsql security definer set search_path = public as $$
declare
  v_row public.public_lookup_limits%rowtype;
  v_hashes jsonb;
  v_count integer;
  v_now timestamptz := now();
begin
  if p_key_hash is null or length(p_key_hash) <> 64 or p_order_hash is null or length(p_order_hash) <> 64 then
    return query select false, v_now + interval '30 minutes', 0;
    return;
  end if;
  insert into public.public_lookup_limits(ip_hash, window_started_at, distinct_order_hashes, updated_at)
  values (p_key_hash, v_now, jsonb_build_array(p_order_hash), v_now)
  on conflict (ip_hash) do nothing;
  select * into v_row from public.public_lookup_limits where ip_hash = p_key_hash for update;
  if v_row.blocked_until is not null and v_row.blocked_until > v_now then
    return query select false, v_row.blocked_until, jsonb_array_length(coalesce(v_row.distinct_order_hashes, '[]'::jsonb));
    return;
  end if;
  if v_row.window_started_at is null or v_row.window_started_at < v_now - interval '5 minutes' then
    v_hashes := jsonb_build_array(p_order_hash);
    v_count := 1;
    update public.public_lookup_limits set window_started_at=v_now, distinct_order_hashes=v_hashes,
      blocked_until=null, failed_attempts=0, updated_at=v_now where ip_hash=p_key_hash;
  else
    v_hashes := coalesce(v_row.distinct_order_hashes, '[]'::jsonb);
    if not (v_hashes ? p_order_hash) then v_hashes := v_hashes || jsonb_build_array(p_order_hash); end if;
    v_count := jsonb_array_length(v_hashes);
    update public.public_lookup_limits set distinct_order_hashes=v_hashes,
      blocked_until=case when v_count > 10 then v_now + interval '30 minutes' else null end,
      updated_at=v_now where ip_hash=p_key_hash;
  end if;
  return query select v_count <= 10,
    case when v_count > 10 then v_now + interval '30 minutes' else null end,
    v_count;
end $$;

-- The database enforces the same narrow allowlist as the API. A device strike
-- is accepted only after the one global reset has already been consumed.
create or replace function public.record_order_security_strike(
  p_order_id uuid,
  p_reason text,
  p_metadata jsonb default '{}'::jsonb
) returns table(security_strikes integer, cooldown_until timestamptz, recorded boolean)
language plpgsql security definer set search_path = public as $$
declare
  v_strikes integer;
  v_cooldown timestamptz;
  v_recorded boolean := false;
  v_reason text := left(coalesce(nullif(trim(p_reason),''),'SECURITY_VIOLATION'),80);
  v_reset_used integer;
begin
  select coalesce(o.security_strikes,0), o.cooldown_until, coalesce(o.customer_device_resets_used,0)
    into v_strikes, v_cooldown, v_reset_used from public.orders o where o.id=p_order_id;
  if not found then raise exception 'order not found'; end if;
  if v_reason not in ('DEVICE_MISMATCH','ORDER_ENUMERATION_ATTACK')
    or (v_reason='DEVICE_MISMATCH' and (v_reset_used < 1
      or p_metadata->>'hardware_mismatch' is distinct from 'true'
      or p_metadata->>'reset_used' is distinct from 'true')) then
    return query select v_strikes, v_cooldown, false;
    return;
  end if;
  if not exists (
    select 1 from public.audit_logs
    where entity_type='order' and entity_id=p_order_id and action='auto_security_strike'
      and metadata->>'reason'=v_reason and created_at > now() - interval '5 minutes'
  ) then
    update public.orders as target set
      security_strikes=coalesce(target.security_strikes,0)+1,
      cooldown_until=case when coalesce(target.security_strikes,0)+1 >= 2 then now()+interval '12 hours' else target.cooldown_until end,
      updated_at=now()
    where target.id=p_order_id
    returning target.security_strikes,target.cooldown_until into v_strikes,v_cooldown;
    v_recorded := true;
    insert into public.audit_logs(actor_type,action,entity_type,entity_id,metadata)
    values('system','auto_security_strike','order',p_order_id,
      jsonb_build_object('reason',v_reason,'strike',v_strikes,'cooldown_until',v_cooldown)||coalesce(p_metadata,'{}'::jsonb));
    insert into public.admin_notifications(dedupe_key,severity,title,message,source,entity_type,entity_id)
    values(concat('security:',p_order_id,':',v_reason,':',floor(extract(epoch from now())/300)),
      case when v_strikes>=2 then 'critical' else 'warning' end,
      case when v_strikes>=2 then 'تم تجميد كشف بيانات طلب' else 'تم تسجيل إنذار أمني' end,
      concat('السبب: ',v_reason,' — عدد المخالفات: ',v_strikes,case when v_cooldown is not null then ' — التجميد حتى '||v_cooldown::text else '' end),
      'security-guard','order',p_order_id)
    on conflict(dedupe_key) do update set read_at=null,updated_at=now();
  end if;
  return query select coalesce(v_strikes,0),v_cooldown,v_recorded;
end $$;

revoke all on function public.check_order_enumeration_limit(text,text) from public, anon, authenticated;
revoke all on function public.record_order_security_strike(uuid,text,jsonb) from public, anon, authenticated;
grant execute on function public.check_order_enumeration_limit(text,text) to service_role;
grant execute on function public.record_order_security_strike(uuid,text,jsonb) to service_role;

commit;
