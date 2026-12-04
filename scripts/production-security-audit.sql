-- Run read-only in Supabase SQL Editor after applying every migration.
select tablename from pg_tables
where schemaname = 'public' and rowsecurity = false
order by tablename;

select table_name, grantee, privilege_type
from information_schema.role_table_grants
where table_schema = 'public'
  and table_name in ('customers','email_accounts','audit_logs','orders',
    'account_assignments','incoming_messages','chatgpt_verification_windows',
    'recaptcha_token_claims','public_rate_limit_buckets')
  and grantee in ('anon','authenticated')
order by table_name, grantee, privilege_type;

select p.oid::regprocedure as exposed_definer
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.prosecdef
  and (has_function_privilege('anon',p.oid,'EXECUTE')
    or has_function_privilege('authenticated',p.oid,'EXECUTE'))
order by 1;

select p.oid::regprocedure as unsafe_search_path
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.prosecdef
  and not exists (select 1 from unnest(p.proconfig) setting
    where setting like 'search_path=%pg_temp%')
order by 1;

select c.relname as invoker_missing
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'v'
  and not coalesce(c.reloptions @> array['security_invoker=true'],false)
order by 1;

select version from supabase_migrations.schema_migrations order by version;
