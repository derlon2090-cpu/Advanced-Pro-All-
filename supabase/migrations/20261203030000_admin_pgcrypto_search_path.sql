-- Supabase commonly installs pgcrypto outside public. These SECURITY DEFINER
-- functions pin their search_path, so an unqualified gen_random_bytes() can
-- fail at runtime even when the extension is installed.
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;

do $$
declare
  v_crypto_schema text;
begin
  select n.nspname into v_crypto_schema
  from pg_catalog.pg_proc p
  join pg_catalog.pg_namespace n on n.oid = p.pronamespace
  where p.proname = 'gen_random_bytes' and p.pronargs = 1
    and p.proargtypes[0] = 'pg_catalog.int4'::regtype
  order by (n.nspname = 'extensions') desc
  limit 1;
  if v_crypto_schema is null then
    raise exception 'pgcrypto.gen_random_bytes(integer) is unavailable';
  end if;

  execute format('alter function public.assign_order_to_available_account(uuid) set search_path = pg_catalog, public, %I', v_crypto_schema);
  execute format('alter function public.admin_order_lifecycle_action(text,text,uuid,text,integer,timestamptz,uuid) set search_path = pg_catalog, public, %I', v_crypto_schema);
  execute format('alter function public.admin_activate_order_with_account(text,uuid,uuid,text) set search_path = pg_catalog, public, %I', v_crypto_schema);
end $$;

notify pgrst, 'reload schema';
