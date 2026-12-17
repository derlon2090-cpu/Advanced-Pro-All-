create or replace function public.launch_schema_status()
returns jsonb language sql stable security definer
set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'ready',
      to_regclass('public.orders') is not null
      and to_regclass('public.webhook_receipts') is not null
      and to_regclass('public.processed_webhook_events') is not null
      and exists(select 1 from information_schema.columns where table_schema='public' and table_name='orders' and column_name='reminder_email')
      and exists(select 1 from information_schema.columns where table_schema='public' and table_name='email_accounts' and column_name='needs_rotation')
      and exists(select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname='check_lookup_failure_guard'),
    'checked_at', now()
  );
$$;

revoke all on function public.launch_schema_status() from public, anon, authenticated;
grant execute on function public.launch_schema_status() to service_role;
