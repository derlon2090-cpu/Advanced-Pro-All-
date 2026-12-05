begin;

revoke update, delete, truncate, references, trigger on public.audit_logs
  from service_role;
grant select, insert on public.audit_logs to service_role;

create or replace function public.audit_account_configuration_change()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_old jsonb;
  v_new jsonb;
  v_row jsonb;
  v_fields text[];
  v_actor text;
  v_actor_type text := 'server';
begin
  if tg_op <> 'INSERT' then v_old := to_jsonb(old); end if;
  if tg_op <> 'DELETE' then v_new := to_jsonb(new); end if;
  if tg_op = 'UPDATE' and v_old = v_new then return null; end if;
  v_row := coalesce(v_new, v_old);

  -- Only the authenticated server forwards an administrator identifier.
  if current_setting('role', true) = 'service_role' then
    v_actor := nullif(nullif(current_setting('request.headers', true), '')::jsonb->>'x-advpro-audit-actor', '');
    if v_actor is not null and length(v_actor) <= 320 then
      v_actor_type := 'admin';
    else
      v_actor := null;
    end if;
  else
    v_actor := coalesce(
      nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub', ''),
      nullif(current_setting('request.jwt.claim.sub', true), '')
    );
    if v_actor is not null then v_actor_type := 'user'; end if;
  end if;

  -- Only explicitly selected fields enter the permanent audit trail.
  v_fields := case tg_table_name
    when 'email_accounts' then array['id','store_id','is_active','service_type','account_mode',
      'max_slots','credential_scope','integrity_status','operational_status','archived_at',
      'subscription_expires_at','password_updated_at']
    when 'stores' then array['id','salla_merchant_id','name']
    when 'system_settings' then array['singleton','banner_active','auto_assignment_paused']
    when 'salla_product_mappings' then array['id','salla_product_id','service_type','duration_days']
    else array[]::text[]
  end;
  if v_old is not null then
    select coalesce(jsonb_object_agg(key, value), '{}'::jsonb) into v_old
      from jsonb_each(v_old) where key = any(v_fields);
  end if;
  if v_new is not null then
    select coalesce(jsonb_object_agg(key, value), '{}'::jsonb) into v_new
      from jsonb_each(v_new) where key = any(v_fields);
  end if;

  insert into public.audit_logs (
    store_id, actor_type, actor_id, action, entity_type, entity_id, metadata, created_at
  ) values (
    (v_row->>'store_id')::uuid, v_actor_type, v_actor, 'row_' || lower(tg_op),
    tg_table_name, (v_row->>'id')::uuid,
    jsonb_build_object('old', v_old, 'new', v_new), clock_timestamp()
  );
  return null;
end;
$$;

revoke all on function public.audit_account_configuration_change()
  from public, anon, authenticated, service_role;

commit;
