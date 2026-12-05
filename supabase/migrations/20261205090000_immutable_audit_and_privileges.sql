-- Immutable audit trail and server-only access to account configuration.
-- Browser roles have no direct privileges. Server actions must use narrowly scoped
-- SECURITY DEFINER RPCs or the service role after authenticating the operator.
begin;

-- RLS with no client policies intentionally denies direct access to these tables.
alter table public.stores enable row level security;
alter table public.email_accounts enable row level security;
alter table public.salla_product_mappings enable row level security;
alter table public.system_settings enable row level security;
alter table public.audit_logs enable row level security;

revoke all on table public.stores, public.email_accounts,
  public.salla_product_mappings, public.system_settings, public.audit_logs
  from public, anon, authenticated;

-- The service role is reserved for trusted server code; never expose its key to
-- browsers. Keep existing server workflows working while denying client roles.
grant all on table public.stores, public.email_accounts,
  public.salla_product_mappings, public.system_settings, public.audit_logs
  to service_role;

-- Identity sequence access is separate from table access.
do $$
declare v_sequence text;
begin
  v_sequence := pg_get_serial_sequence('public.audit_logs', 'id');
  if v_sequence is not null then
    execute format('revoke all on sequence %s from public, anon, authenticated', v_sequence);
    execute format('grant usage, select on sequence %s to service_role', v_sequence);
  end if;
end
$$;

-- Enforce append-only behavior for every caller, including service_role.
create or replace function public.reject_audit_log_mutation()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  raise exception 'audit_logs is append-only; % is forbidden', tg_op
    using errcode = '55000';
end
$$;

drop trigger if exists protect_crunchyroll_consent_audit on public.audit_logs;
drop trigger if exists audit_logs_reject_row_mutation on public.audit_logs;
create trigger audit_logs_reject_row_mutation
  before update or delete on public.audit_logs
  for each row execute function public.reject_audit_log_mutation();

drop trigger if exists audit_logs_reject_truncate on public.audit_logs;
create trigger audit_logs_reject_truncate
  before truncate on public.audit_logs
  for each statement execute function public.reject_audit_log_mutation();

revoke all on function public.reject_audit_log_mutation() from public, anon, authenticated;

-- Automatically capture account/configuration row changes. Secret-bearing
-- columns are omitted from snapshots to avoid duplicating credentials in logs.
create or replace function public.audit_account_configuration_change()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_old jsonb;
  v_new jsonb;
  v_row jsonb;
  v_actor_id text;
  v_entity_id uuid;
  v_store_id uuid;
  v_action text := lower(tg_op);
begin
  if tg_op <> 'INSERT' then
    v_old := to_jsonb(old) - array[
      'encrypted_connection', 'password', 'secret', 'access_token',
      'refresh_token', 'client_secret', 'token_hash'
    ];
    v_row := to_jsonb(old);
  end if;
  if tg_op <> 'DELETE' then
    v_new := to_jsonb(new) - array[
      'encrypted_connection', 'password', 'secret', 'access_token',
      'refresh_token', 'client_secret', 'token_hash'
    ];
    v_row := to_jsonb(new);
  end if;

  v_actor_id := nullif(current_setting('request.jwt.claim.sub', true), '');
  if v_actor_id is null then
    v_actor_id := nullif(current_setting('app.actor_id', true), '');
  end if;

  begin
    v_entity_id := nullif(v_row->>'id', '')::uuid;
  exception when invalid_text_representation then
    v_entity_id := null;
  end;
  begin
    v_store_id := nullif(v_row->>'store_id', '')::uuid;
  exception when invalid_text_representation then
    v_store_id := null;
  end;

  insert into public.audit_logs (
    store_id, actor_type, actor_id, action, entity_type, entity_id, metadata, created_at
  ) values (
    v_store_id,
    case when v_actor_id is null then 'server' else 'user' end,
    v_actor_id,
    'row_' || v_action,
    tg_table_name,
    v_entity_id,
    jsonb_build_object('old', v_old, 'new', v_new),
    clock_timestamp()
  );

  if tg_op = 'DELETE' then return old; end if;
  return new;
end
$$;

revoke all on function public.audit_account_configuration_change() from public, anon, authenticated;

drop trigger if exists audit_stores_changes on public.stores;
create trigger audit_stores_changes
  after insert or update or delete on public.stores
  for each row execute function public.audit_account_configuration_change();

drop trigger if exists audit_email_accounts_changes on public.email_accounts;
create trigger audit_email_accounts_changes
  after insert or update or delete on public.email_accounts
  for each row execute function public.audit_account_configuration_change();

drop trigger if exists audit_product_mappings_changes on public.salla_product_mappings;
create trigger audit_product_mappings_changes
  after insert or update or delete on public.salla_product_mappings
  for each row execute function public.audit_account_configuration_change();

drop trigger if exists audit_system_settings_changes on public.system_settings;
create trigger audit_system_settings_changes
  after insert or update or delete on public.system_settings
  for each row execute function public.audit_account_configuration_change();

commit;
