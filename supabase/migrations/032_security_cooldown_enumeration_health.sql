-- Two-strike cooldown, persistent order-enumeration protection and audited admin recovery.

alter table public.orders
  add column if not exists cooldown_until timestamptz;

alter table public.public_lookup_limits
  add column if not exists window_started_at timestamptz,
  add column if not exists distinct_order_hashes jsonb not null default '[]'::jsonb;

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

  if v_row.window_started_at is null or v_row.window_started_at < v_now - interval '10 minutes' then
    v_hashes := jsonb_build_array(p_order_hash);
    v_count := 1;
    update public.public_lookup_limits set window_started_at=v_now, distinct_order_hashes=v_hashes,
      blocked_until=null, failed_attempts=0, updated_at=v_now where ip_hash=p_key_hash;
  else
    v_hashes := coalesce(v_row.distinct_order_hashes, '[]'::jsonb);
    if not (v_hashes ? p_order_hash) then v_hashes := v_hashes || jsonb_build_array(p_order_hash); end if;
    v_count := jsonb_array_length(v_hashes);
    update public.public_lookup_limits set distinct_order_hashes=v_hashes,
      blocked_until=case when v_count > 5 then v_now + interval '30 minutes' else null end,
      updated_at=v_now where ip_hash=p_key_hash;
  end if;

  return query select v_count <= 5,
    case when v_count > 5 then v_now + interval '30 minutes' else null end,
    v_count;
end $$;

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
begin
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
    if not found then raise exception 'order not found'; end if;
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
  else
    select target.security_strikes,target.cooldown_until into v_strikes,v_cooldown from public.orders as target where target.id=p_order_id;
  end if;
  return query select coalesce(v_strikes,0),v_cooldown,v_recorded;
end $$;

create or replace function public.admin_unlock_order_cooldown(p_order_id uuid)
returns boolean language plpgsql security definer set search_path = public as $$
begin
  update public.orders set cooldown_until=null,updated_at=now() where id=p_order_id;
  if not found then return false; end if;
  insert into public.audit_logs(actor_type,action,entity_type,entity_id,metadata)
  values('admin','security_cooldown_unlocked','order',p_order_id,'{}'::jsonb);
  return true;
end $$;

revoke all on function public.check_order_enumeration_limit(text,text) from public;
revoke all on function public.record_order_security_strike(uuid,text,jsonb) from public;
revoke all on function public.admin_unlock_order_cooldown(uuid) from public;
