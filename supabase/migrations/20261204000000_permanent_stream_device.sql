begin;

alter table public.orders
  add column if not exists device_permanently_locked boolean not null default false;

-- Existing selections are already customer commitments and cannot be reopened.
update public.orders set device_permanently_locked = true
where bound_stream_device_type is not null and not device_permanently_locked;

create or replace function public.enforce_permanent_stream_device()
returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if new.bound_stream_device_type is not null then new.device_permanently_locked := true; end if;
    return new;
  end if;
  if old.device_permanently_locked or old.bound_stream_device_type is not null then
    if new.bound_stream_device_type is distinct from old.bound_stream_device_type
      or new.bound_stream_at is distinct from old.bound_stream_at
      or (old.bound_stream_device_fingerprint is not null
        and new.bound_stream_device_fingerprint is distinct from old.bound_stream_device_fingerprint)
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

drop trigger if exists enforce_permanent_stream_device_trigger on public.orders;
drop trigger if exists enforce_permanent_stream_device_insert_trigger on public.orders;
create trigger enforce_permanent_stream_device_insert_trigger
before insert on public.orders for each row execute function public.enforce_permanent_stream_device();
create trigger enforce_permanent_stream_device_trigger
before update of bound_stream_device_type, bound_stream_device_name,
  bound_stream_device_fingerprint, bound_stream_at, device_permanently_locked
on public.orders for each row execute function public.enforce_permanent_stream_device();

revoke all on function public.enforce_permanent_stream_device() from public, anon, authenticated;
grant execute on function public.enforce_permanent_stream_device() to service_role;

commit;
