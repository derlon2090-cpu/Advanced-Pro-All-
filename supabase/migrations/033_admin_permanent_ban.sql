create table if not exists public.admin_security_blocks (
  id uuid primary key default gen_random_uuid(),
  identifier text not null unique,
  ip_address inet,
  device_hash text,
  user_agent text,
  country text,
  failed_attempts integer not null default 0 check (failed_attempts between 0 and 3),
  is_permanently_banned boolean not null default false,
  ban_id uuid,
  banned_at timestamptz,
  unbanned_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists admin_security_active_bans on public.admin_security_blocks (ban_id)
  where is_permanently_banned;

create table if not exists public.admin_security_alerts (
  id uuid primary key,
  title text not null,
  details jsonb not null,
  ip_address inet,
  device_hash text,
  is_read boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists admin_security_unread_alerts on public.admin_security_alerts (created_at desc)
  where not is_read;

alter table public.admin_security_blocks enable row level security;
alter table public.admin_security_alerts enable row level security;
revoke all on public.admin_security_blocks, public.admin_security_alerts from public, anon, authenticated;
grant select on public.admin_security_blocks, public.admin_security_alerts to service_role;

create or replace view public.admin_banned_devices with (security_invoker = true) as
  select distinct on (ban_id) ban_id, ip_address, device_hash, country, banned_at
  from public.admin_security_blocks
  where is_permanently_banned
  order by ban_id, updated_at desc, id;
revoke all on public.admin_banned_devices from public, anon, authenticated;
grant select on public.admin_banned_devices to service_role;

create or replace function public.check_admin_login_block(p_ip inet, p_device_hash text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.admin_security_blocks
    where is_permanently_banned
      and identifier in ('ip:' || host(p_ip), 'device:' || p_device_hash)
  );
$$;

create or replace function public.record_admin_login(
  p_ip inet, p_device_hash text, p_failed boolean,
  p_user_agent text, p_country text, p_device text, p_browser text
)
returns table (banned boolean, attempts_remaining integer, incident_id uuid, incident_at timestamptz)
language plpgsql security definer set search_path = '' as $$
declare
  v_keys text[] := array_remove(array['ip:' || host(p_ip), 'device:' || p_device_hash], null);
  v_count integer;
  v_id uuid;
  v_now timestamptz := now();
  v_details jsonb;
  v_title text := 'تنبيه أمني: حظر جهاز بعد 3 محاولات دخول خاطئة';
begin
  -- Serialize mutations across IP and browser records, including manual lifts.
  perform pg_advisory_xact_lock(41037, 1);
  if public.check_admin_login_block(p_ip, p_device_hash) then
    return query select true, 0, null::uuid, null::timestamptz;
    return;
  end if;

  if not p_failed then
    update public.admin_security_blocks
      set failed_attempts = 0, updated_at = v_now
      where identifier = any(v_keys) and failed_attempts > 0;
    return query select false, 3, null::uuid, null::timestamptz;
    return;
  end if;

  insert into public.admin_security_blocks as blocks
    (identifier, ip_address, device_hash, user_agent, country, failed_attempts, updated_at)
  select key, p_ip, p_device_hash, p_user_agent, p_country, 1, v_now
    from unnest(v_keys) as keys(key)
  on conflict (identifier) do update set
    ip_address = excluded.ip_address, device_hash = excluded.device_hash,
    user_agent = excluded.user_agent, country = excluded.country,
    failed_attempts = least(3, blocks.failed_attempts + 1), updated_at = v_now;

  select max(failed_attempts) into v_count from public.admin_security_blocks where identifier = any(v_keys);
  if coalesce(v_count, 0) < 3 then
    return query select false, 3 - coalesce(v_count, 0), null::uuid, null::timestamptz;
    return;
  end if;

  v_id := gen_random_uuid();
  update public.admin_security_blocks set
    is_permanently_banned = true, ban_id = v_id, banned_at = v_now,
    unbanned_by = null, updated_at = v_now
    where identifier = any(v_keys);
  v_details := jsonb_build_object('device', p_device, 'browser', p_browser, 'country', p_country,
    'ip', host(p_ip), 'banned_at', v_now);
  insert into public.admin_security_alerts (id, title, details, ip_address, device_hash, created_at)
    values (v_id, v_title, v_details, p_ip, p_device_hash, v_now);
  insert into public.admin_notifications (dedupe_key, severity, title, message, source, entity_type, entity_id)
    values ('admin-login-ban:' || v_id, 'critical', v_title,
      concat_ws(' · ', p_device, p_browser, p_country, host(p_ip), to_char(v_now at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS') || ' UTC'),
      'admin_security', 'admin_security_alert', v_id);
  insert into public.audit_logs (actor_type, action, entity_type, entity_id, metadata)
    values ('system', 'admin_login_permanent_ban', 'admin_security_alert', v_id, v_details);
  return query select true, 0, v_id, v_now;
end;
$$;

create or replace function public.unban_admin_login(p_ban_id uuid, p_actor text)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(41037, 1);
  update public.admin_security_blocks set
    is_permanently_banned = false, failed_attempts = 0, unbanned_by = p_actor, updated_at = now()
    where ban_id = p_ban_id and is_permanently_banned;
  if not found then return false; end if;
  insert into public.audit_logs (actor_type, actor_id, action, entity_type, entity_id)
    values ('admin', p_actor, 'admin_login_unbanned', 'admin_security_alert', p_ban_id);
  return true;
end;
$$;

create or replace function public.read_admin_security_alerts()
returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.admin_security_alerts set is_read = true where not is_read;
  update public.admin_notifications set read_at = now(), updated_at = now()
    where source = 'admin_security' and read_at is null;
end;
$$;

revoke all on function public.check_admin_login_block(inet, text),
  public.record_admin_login(inet, text, boolean, text, text, text, text),
  public.unban_admin_login(uuid, text), public.read_admin_security_alerts() from public, anon, authenticated;
grant execute on function public.check_admin_login_block(inet, text),
  public.record_admin_login(inet, text, boolean, text, text, text, text),
  public.unban_admin_login(uuid, text), public.read_admin_security_alerts() to service_role;
