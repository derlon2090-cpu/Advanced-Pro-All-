begin;

create table if not exists public.lookup_failure_guard (
  key_hash text primary key,
  failed_attempts integer not null default 0,
  window_started_at timestamptz not null default now(),
  recent_numbers jsonb not null default '[]'::jsonb,
  blocked_until timestamptz,
  updated_at timestamptz not null default now()
);
alter table public.lookup_failure_guard enable row level security;
revoke all on public.lookup_failure_guard from public,anon,authenticated;

create or replace function public.check_lookup_failure_guard(
  p_ip_hash text,p_prefix_hash text,p_number text,p_record boolean
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare
  v_key text;
  v_row public.lookup_failure_guard%rowtype;
  v_now timestamptz:=clock_timestamp();
  v_recent jsonb;
  v_count integer;
  v_distinct integer;
  v_spread bigint;
  v_blocked boolean:=false;
  v_sequential boolean:=false;
  v_until timestamptz;
  v_key_until timestamptz;
  v_limit integer;
begin
  if p_ip_hash !~ '^[a-f0-9]{64}$' or p_prefix_hash !~ '^[a-f0-9]{64}$' then
    return jsonb_build_object('blocked',true,'retry_after',60);
  end if;
  -- A prefix lock serializes failures from multiple addresses in that network.
  if p_record then perform pg_advisory_xact_lock(hashtextextended(p_prefix_hash,0)); end if;
  foreach v_key in array array[p_ip_hash,p_prefix_hash] loop
    v_limit:=case when v_key=p_ip_hash then 5 else 15 end;
    if p_record then
      insert into public.lookup_failure_guard(key_hash) values(v_key) on conflict do nothing;
      select * into v_row from public.lookup_failure_guard where key_hash=v_key for update;
    else
      select * into v_row from public.lookup_failure_guard where key_hash=v_key;
    end if;
    if not found then continue; end if;
    if v_row.blocked_until>v_now then
      v_blocked:=true;
      v_until:=greatest(v_until,v_row.blocked_until);
      continue;
    end if;
    if not p_record then continue; end if;
    v_key_until:=null;
    v_count:=case when v_row.window_started_at<v_now-interval '10 minutes' then 1 else v_row.failed_attempts+1 end;
    select coalesce(jsonb_agg(value),'[]'::jsonb) into v_recent
      from jsonb_array_elements(v_row.recent_numbers) value
      where (value->>'at')::timestamptz>v_now-interval '2 minutes';
    if p_number ~ '^[0-9]{7,12}$' then
      v_recent:=v_recent||jsonb_build_array(jsonb_build_object('n',p_number,'at',v_now));
    end if;
    select count(distinct value->>'n'),max((value->>'n')::bigint)-min((value->>'n')::bigint)
      into v_distinct,v_spread from jsonb_array_elements(v_recent) value;
    if v_count>=v_limit or (v_distinct>=3 and v_spread<=50) then
      v_key_until:=v_now+interval '30 minutes';
      v_until:=greatest(v_until,v_key_until);
      v_blocked:=true;
      v_sequential:=v_sequential or (v_distinct>=3 and v_spread<=50);
    end if;
    update public.lookup_failure_guard set failed_attempts=v_count,
      window_started_at=case when v_row.window_started_at<v_now-interval '10 minutes' then v_now else v_row.window_started_at end,
      recent_numbers=v_recent,blocked_until=v_key_until,updated_at=v_now where key_hash=v_key;
  end loop;
  if v_sequential then
    insert into public.audit_logs(actor_type,action,entity_type,metadata)
      values('system','sequential_order_probe','lookup',jsonb_build_object('ip_hash',p_ip_hash,'prefix_hash',p_prefix_hash,'window','2 minutes'));
  end if;
  return jsonb_build_object('blocked',v_blocked,'retry_after',case when v_blocked then greatest(1,ceil(extract(epoch from v_until-v_now))::integer) else 0 end);
end $$;
revoke all on function public.check_lookup_failure_guard(text,text,text,boolean) from public,anon,authenticated;
grant execute on function public.check_lookup_failure_guard(text,text,text,boolean) to service_role;
commit;
