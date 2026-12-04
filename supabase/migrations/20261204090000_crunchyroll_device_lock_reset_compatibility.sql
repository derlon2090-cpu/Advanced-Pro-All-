begin;

-- The earlier generic stream lock must allow the two guarded Crunchyroll
-- transitions introduced by the TV reset and permanent viewing migrations.
create or replace function public.enforce_permanent_stream_device()
returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
  v_admin_unlock boolean;
  v_tv_reset boolean;
begin
  if tg_op = 'INSERT' then
    if new.bound_stream_device_type is not null then
      new.device_permanently_locked := true;
    end if;
    return new;
  end if;

  v_admin_unlock := old.service_type::text = 'crunchyroll'
    and old.crunchyroll_device_permanently_locked
    and not new.crunchyroll_device_permanently_locked
    and new.crunchyroll_locked_device_type is null
    and new.crunchyroll_locked_device_label is null
    and new.crunchyroll_locked_screen_fingerprint is null
    and new.bound_stream_device_type is null
    and new.bound_stream_device_name is null
    and new.bound_stream_device_fingerprint is null;
  if v_admin_unlock then
    new.device_permanently_locked := false;
    return new;
  end if;

  v_tv_reset := old.service_type::text = 'crunchyroll'
    and old.bound_stream_device_type = 'tv'
    and new.bound_stream_device_type = 'tv'
    and old.bound_stream_device_fingerprint is not null
    and new.bound_stream_device_fingerprint is null
    and coalesce(old.crunchyroll_tv_reset_count, 0) = 0
    and new.crunchyroll_tv_reset_count = 1
    and new.crunchyroll_tv_reset_expected_fingerprint = old.bound_stream_device_fingerprint;

  if old.device_permanently_locked or old.bound_stream_device_type is not null then
    if new.bound_stream_device_type is distinct from old.bound_stream_device_type
      or new.bound_stream_at is distinct from old.bound_stream_at
      or (old.bound_stream_device_fingerprint is not null
        and new.bound_stream_device_fingerprint is distinct from old.bound_stream_device_fingerprint
        and not v_tv_reset)
      or (old.bound_stream_device_fingerprint is not null
        and new.bound_stream_device_name is distinct from old.bound_stream_device_name)
    then
      raise exception 'STREAM_DEVICE_PERMANENTLY_LOCKED' using errcode = '23514';
    end if;
    new.device_permanently_locked := true;
  elsif new.bound_stream_device_type is not null then
    new.device_permanently_locked := true;
  end if;
  return new;
end $$;

revoke all on function public.enforce_permanent_stream_device() from public, anon, authenticated;
grant execute on function public.enforce_permanent_stream_device() to service_role;

commit;
