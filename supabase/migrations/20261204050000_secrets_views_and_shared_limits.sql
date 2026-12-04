begin;

revoke create on schema public from public, anon, authenticated;

-- Existing Base32 seeds remain readable only to the one-time server migration.
alter table public.email_accounts
  drop constraint if exists email_accounts_totp_secret_base32;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'email_accounts_totp_secret_encrypted') then
    alter table public.email_accounts
      add constraint email_accounts_totp_secret_encrypted
      check (totp_secret is null or totp_secret ~ '^enc:v2:[A-Za-z0-9_-]+$') not valid;
  end if;
end $$;
alter table public.email_accounts
  alter column crunchyroll_profiles set default '[]'::jsonb;
comment on column public.email_accounts.totp_secret is
  'AES-256-GCM encrypted Base32 seed. Migrate legacy rows before validating the constraint.';

alter view public.admin_capacity_radar set (security_invoker = true);
alter view public.admin_password_rotation_queue set (security_invoker = true);
revoke all on public.admin_capacity_radar, public.admin_password_rotation_queue
  from public, anon, authenticated;
grant select on public.admin_capacity_radar, public.admin_password_rotation_queue
  to service_role;

-- PostgreSQL grants EXECUTE on new functions to PUBLIC unless revoked.
-- Revoke every existing SECURITY DEFINER overload using its exact signature.
do $$
declare item record;
  safe_path text;
  quoted_path text;
begin
  for item in
    select p.oid::regprocedure as signature,
      (select substr(setting, length('search_path=') + 1)
       from unnest(p.proconfig) setting where setting like 'search_path=%' limit 1) as current_path
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prosecdef
  loop
    -- Keep trusted extension schemas required by pgcrypto; put pg_temp last.
    safe_path := case when item.current_path is null then 'public'
      when btrim(item.current_path) in ('', '""') then 'pg_catalog'
      else item.current_path end;
    if safe_path !~ '^[A-Za-z_][A-Za-z_0-9]*(\s*,\s*[A-Za-z_][A-Za-z_0-9]*)*$' then
      raise exception 'Unexpected search_path for %', item.signature;
    end if;
    select string_agg(format('%I', btrim(schema_name)), ', ') into quoted_path
      from unnest(string_to_array(safe_path, ',')) schema_name;
    execute format('alter function %s set search_path = %s, pg_temp', item.signature, quoted_path);
    execute format('revoke all on function %s from public, anon, authenticated', item.signature);
    execute format('grant execute on function %s to service_role', item.signature);
  end loop;
end $$;

create table if not exists public.public_rate_limit_buckets (
  scope text not null,
  key_hash text not null,
  window_started_at timestamptz not null,
  hits integer not null default 0,
  primary key (scope, key_hash)
);
alter table public.public_rate_limit_buckets enable row level security;
revoke all on public.public_rate_limit_buckets from public, anon, authenticated;
grant select, insert, update, delete on public.public_rate_limit_buckets to service_role;

create or replace function public.take_public_rate_limit(
  p_scope text, p_key_hash text, p_limit integer, p_window_seconds integer
) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$
declare v_hits integer;
begin
  if p_scope !~ '^[a-z_]{1,48}$' or p_key_hash !~ '^[a-f0-9]{64}$'
    or p_limit not between 1 and 1000 or p_window_seconds not between 1 and 3600
  then raise exception 'invalid rate limit input'; end if;
  insert into public.public_rate_limit_buckets as bucket(scope,key_hash,window_started_at,hits)
    values(p_scope,p_key_hash,clock_timestamp(),1)
    on conflict(scope,key_hash) do update
      set hits = case when bucket.window_started_at <= clock_timestamp() - make_interval(secs => p_window_seconds)
        then 1 else least(bucket.hits + 1, p_limit + 1) end,
          window_started_at = case when bucket.window_started_at <= clock_timestamp() - make_interval(secs => p_window_seconds)
        then clock_timestamp() else bucket.window_started_at end
    returning hits into v_hits;
  if random() < 0.001 then
    delete from public.public_rate_limit_buckets
      where window_started_at < clock_timestamp() - interval '1 day';
  end if;
  return v_hits <= p_limit;
end $$;
revoke all on function public.take_public_rate_limit(text,text,integer,integer)
  from public, anon, authenticated;
grant execute on function public.take_public_rate_limit(text,text,integer,integer)
  to service_role;

commit;
