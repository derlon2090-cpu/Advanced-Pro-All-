begin;

-- Append once per transaction and scope. No shared counter lock between
-- concurrent order, seat and delivery transactions. No row data is copied.
create table if not exists public.admin_change_marks(
  kind text not null,
  xid bigint not null default txid_current(),
  recorded_at timestamptz not null default clock_timestamp(),
  primary key(kind,xid)
);
create table if not exists public.admin_change_channel(
  singleton boolean primary key default true check(singleton),
  retired jsonb not null default '{}'::jsonb,
  topic text not null default replace(gen_random_uuid()::text||gen_random_uuid()::text,'-','')
);
insert into public.admin_change_channel default values on conflict do nothing;
alter table public.admin_change_marks enable row level security;
alter table public.admin_change_channel enable row level security;
revoke all on public.admin_change_marks, public.admin_change_channel from public, anon, authenticated;

create or replace function public.mark_admin_change() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  scope text := tg_argv[0];
  ignored text[] := array['updated_at'];
  channel text;
begin
  if tg_table_name='device_access_events' and tg_op='INSERT' and
     (to_jsonb(new)->>'decision') = 'trusted_exact' then
    return null;
  end if;
  if tg_op='UPDATE' then
    if tg_table_name='email_accounts' then
      ignored := ignored || array['imap_sync_locked_until','imap_last_checked_at','imap_last_success_at','health_checked_at','last_received_at'];
    elsif tg_table_name='orders' then
      ignored := ignored || array['bound_stream_last_seen_at','last_seen_at','last_access_at'];
    elsif tg_table_name='device_access_events' then
      ignored := ignored || array['imap_last_checked_at'];
    end if;
    if (to_jsonb(new)-ignored) is not distinct from (to_jsonb(old)-ignored) then return null; end if;
  end if;
  insert into public.admin_change_marks(kind) values(scope) on conflict do nothing;
  if not found or scope <> 'dashboard' then return null; end if;

  -- Broadcast only an empty invalidation. The API still verifies the admin
  -- session and the committed change marker before any data can be refreshed.
  begin
    select topic into channel from public.admin_change_channel where singleton;
    if channel is not null and to_regprocedure('realtime.send(jsonb,text,text,boolean)') is not null then
      perform realtime.send('{}'::jsonb,'change',channel,false);
    end if;
  exception when others then null; -- the 30s reconciliation still sees the mark
  end;
  return null;
exception when others then
  raise warning 'admin change marker unavailable (%)', sqlstate;
  return null;
end $$;
revoke all on function public.mark_admin_change() from public, anon, authenticated;

do $$
declare tbl text; scope text;
begin
  foreach tbl in array array[
    'orders','account_assignments','email_accounts','customers','order_reviews','compensation_requests',
    'salla_product_mappings','system_settings','referral_coupons','mail_security_events',
    'service_reauth_sessions','device_access_events','admin_notifications','admin_security_alerts',
    'inbound_verification_messages','gmail_forwarding_confirmations','mail_delivery_logs'
  ] loop
    if to_regclass('public.'||tbl) is null then continue; end if;
    scope := case
      when tbl in ('admin_notifications','admin_security_alerts') then 'alerts'
      when tbl in ('inbound_verification_messages','gmail_forwarding_confirmations','mail_delivery_logs') then 'mail'
      else 'dashboard' end;
    execute format('drop trigger if exists admin_change_mark on public.%I',tbl);
    execute format('create trigger admin_change_mark after insert or update or delete on public.%I for each row execute function public.mark_admin_change(%L)',tbl,scope);
  end loop;
end $$;

-- Count as well as max so a slow transaction committing out of order is seen.
create or replace function public.admin_watch_state(p_alerts text default null)
returns jsonb language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  marks jsonb;
  result jsonb;
begin
  select coalesce(jsonb_object_agg(kind,latest::text||'-'||(total+coalesce((retired->>kind)::bigint,0))::text),'{}'::jsonb) into marks
  from (select kind,max(xid) latest,count(*) total from public.admin_change_marks group by kind) m
  cross join public.admin_change_channel;
  result := jsonb_build_object('revision',coalesce(marks->>'dashboard','0'),
    'mail',coalesce(marks->>'mail','0'),'alerts',coalesce(marks->>'alerts','0'),
    'topic',(select topic from public.admin_change_channel where singleton));
  if p_alerts = 'baseline' then return result - 'topic'; end if;
  if p_alerts is distinct from (result->>'alerts') then
    select result || jsonb_build_object(
      'security_unread',(select count(*) from public.admin_security_alerts where not is_read),
      'unread_count',(select count(*) from public.admin_notifications where not is_read),
      'critical_unread',coalesce(bool_or(not n.is_read and n.severity='critical'),false),
      'notifications',coalesce(jsonb_agg(n order by n.id desc),'[]'::jsonb)
    ) into result from (
      select id,category,severity,title,message,source,entity_type,entity_id,action_tab,action_ref_id,is_read,read_at,created_at,updated_at
      from public.admin_notifications order by id desc limit 100
    ) n;
  end if;
  return result;
end $$;
revoke all on function public.admin_watch_state(text) from public, anon, authenticated;
grant execute on function public.admin_watch_state(text) to service_role;

-- Bound storage in Postgres, without invoking a Vercel function.
do $$
begin
  if to_regprocedure('cron.schedule(text,text,text)') is not null then
    perform cron.schedule('admin-change-retention','24 2 * * *',
      -- Preserve the version across pruning, including late commits.
      $job$with removed as (
        delete from public.admin_change_marks m where recorded_at < now()-interval '24 hours'
          and xid < (select max(xid) from public.admin_change_marks where kind=m.kind)
        returning kind
      ), totals as (select kind,count(*) n from removed group by kind)
      update public.admin_change_channel c set retired=c.retired ||
        (select jsonb_object_agg(kind,n+coalesce((c.retired->>kind)::bigint,0)) from totals)
      where exists(select from totals)$job$);
  end if;
end $$;
commit;
