-- Exclusive owner-device binding for the administration portal.
create table if not exists public.admin_trusted_devices(
  singleton boolean primary key default true check(singleton),
  device_hash text not null check(length(device_hash)=64),
  platform_hash text not null check(length(platform_hash)=64),
  trusted_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);
alter table public.admin_trusted_devices enable row level security;
revoke all on public.admin_trusted_devices from public,anon,authenticated;

create or replace function public.check_admin_owner_device(p_device_hash text,p_platform_hash text,p_is_windows boolean)
returns text language plpgsql security definer set search_path=public as $$
declare v public.admin_trusted_devices%rowtype;
begin
  select * into v from public.admin_trusted_devices where singleton=true;
  if not found then return case when p_is_windows and p_device_hash is not null then 'unclaimed' else 'denied' end; end if;
  if p_is_windows and v.device_hash=p_device_hash and v.platform_hash=p_platform_hash then
    update public.admin_trusted_devices set last_seen_at=now() where singleton=true;
    return 'trusted';
  end if;
  return 'denied';
end $$;

create or replace function public.claim_admin_owner_device(p_device_hash text,p_platform_hash text,p_force boolean default false)
returns boolean language plpgsql security definer set search_path=public as $$
begin
  if p_device_hash is null or length(p_device_hash)<>64 or p_platform_hash is null or length(p_platform_hash)<>64 then return false; end if;
  insert into public.admin_trusted_devices(singleton,device_hash,platform_hash)
  values(true,p_device_hash,p_platform_hash) on conflict(singleton) do nothing;
  if found then return true; end if;
  if p_force then update public.admin_trusted_devices set device_hash=p_device_hash,platform_hash=p_platform_hash,trusted_at=now(),last_seen_at=now() where singleton=true; return true; end if;
  return exists(select 1 from public.admin_trusted_devices where singleton=true and device_hash=p_device_hash and platform_hash=p_platform_hash);
end $$;

create or replace function public.record_admin_owner_denial(p_ip inet,p_device_hash text,p_platform_hash text)
returns void language plpgsql security definer set search_path=public as $$
begin
  insert into public.audit_logs(actor_type,action,entity_type,metadata)
  values('system','admin_owner_device_denied','admin_portal',jsonb_build_object('ip',p_ip,'device_hash',p_device_hash,'platform_hash',p_platform_hash));
  insert into public.admin_notifications(dedupe_key,category,severity,title,message,source,action_tab,is_read,updated_at)
  values('owner-device-denied:'||coalesce(p_device_hash,'none')||':'||to_char(now(),'YYYYMMDDHH24'),'security','critical','محاولة وصول مخفية للوحة الإدارة','رُفض جهاز غير معتمد وأُعيدت له صفحة 404.','admin_owner_lock','security',false,now())
  on conflict(dedupe_key) do update set is_read=false,read_at=null,updated_at=now();
end $$;

revoke all on function public.check_admin_owner_device(text,text,boolean),public.claim_admin_owner_device(text,text,boolean),public.record_admin_owner_denial(inet,text,text) from public,anon,authenticated;
grant execute on function public.check_admin_owner_device(text,text,boolean),public.claim_admin_owner_device(text,text,boolean),public.record_admin_owner_denial(inet,text,text) to service_role;
