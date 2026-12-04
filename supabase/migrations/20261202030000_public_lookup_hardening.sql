begin;

-- Five distinct order guesses in five minutes lock the source for 30 minutes.
-- The lock is shared by all public portals because they all call this RPC.
create or replace function public.check_order_enumeration_limit(
  p_key_hash text,
  p_order_hash text
) returns table(allowed boolean, blocked_until timestamptz, distinct_count integer)
language plpgsql security definer set search_path = public as $$
declare
  v_row public.public_lookup_limits%rowtype;
  v_hashes jsonb;
  v_count integer;
  v_blocked_until timestamptz;
  v_now timestamptz := now();
begin
  if p_key_hash is null or length(p_key_hash) <> 64 or p_order_hash is null or length(p_order_hash) <> 64 then
    return query select false, v_now + interval '30 minutes', 0;
    return;
  end if;
  insert into public.public_lookup_limits(ip_hash, window_started_at, distinct_order_hashes, updated_at)
  values (p_key_hash, v_now, jsonb_build_array(p_order_hash), v_now)
  on conflict (ip_hash) do nothing;
  select * into v_row from public.public_lookup_limits where ip_hash = p_key_hash for update;
  if v_row.blocked_until is not null and v_row.blocked_until > v_now then
    return query select false, v_row.blocked_until, jsonb_array_length(coalesce(v_row.distinct_order_hashes, '[]'::jsonb));
    return;
  end if;
  if v_row.window_started_at is null or v_row.window_started_at < v_now - interval '5 minutes' then
    v_hashes := jsonb_build_array(p_order_hash);
    v_count := 1;
    v_blocked_until := null;
    update public.public_lookup_limits set window_started_at=v_now, distinct_order_hashes=v_hashes,
      blocked_until=null, failed_attempts=0, updated_at=v_now where ip_hash=p_key_hash;
  else
    v_hashes := coalesce(v_row.distinct_order_hashes, '[]'::jsonb);
    if not (v_hashes ? p_order_hash) then v_hashes := v_hashes || jsonb_build_array(p_order_hash); end if;
    v_count := jsonb_array_length(v_hashes);
    v_blocked_until := case when v_count >= 5 then v_now + interval '30 minutes' else null end;
    update public.public_lookup_limits set distinct_order_hashes=v_hashes,
      failed_attempts=v_count, blocked_until=v_blocked_until, updated_at=v_now where ip_hash=p_key_hash;
  end if;
  if v_blocked_until is not null then
    insert into public.admin_notifications(dedupe_key,category,severity,title,message,source,action_tab,is_read,updated_at)
    values('public-lookup-lock:'||left(p_key_hash,24)||':'||floor(extract(epoch from v_now)/1800),
      'security','critical','حظر استعلامات مشبوهة','تم قفل مصدر لمدة 30 دقيقة بعد 5 محاولات فاشلة عبر بوابات العملاء.',
      'public-lookup-security','security',false,v_now)
    on conflict(dedupe_key) do update set is_read=false,read_at=null,updated_at=v_now;
  end if;
  return query select v_blocked_until is null, v_blocked_until, v_count;
end $$;

revoke all on function public.check_order_enumeration_limit(text,text) from public, anon, authenticated;
grant execute on function public.check_order_enumeration_limit(text,text) to service_role;

commit;
