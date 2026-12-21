-- Keep only a digest and the date after an expired order is deleted.
create table public.order_expiry_receipts (
  number_digest bytea primary key,
  expires_at timestamptz not null
);
alter table public.order_expiry_receipts enable row level security;
revoke all on public.order_expiry_receipts from public,anon,authenticated;
create function public.keep_order_expiry() returns trigger
language plpgsql security definer set search_path=pg_catalog,public as $$
begin
  if old.expires_at <= now() and old.status::text not in ('cancelled','refunded','suspended')
    and old.payment_status in ('paid','completed') then
    insert into public.order_expiry_receipts(number_digest,expires_at)
    select distinct sha256(convert_to(trim(leading '#' from ref),'UTF8')),old.expires_at
    from unnest(array[old.order_number::text,old.reference_id::text,old.salla_reference_id::text,old.salla_order_id::text]) ref
    where ref ~ '^#?[0-9]{1,30}$'
    on conflict(number_digest) do update set expires_at=greatest(order_expiry_receipts.expires_at,excluded.expires_at);
  end if;
  return old;
end $$;
revoke all on function public.keep_order_expiry() from public,anon,authenticated;
create trigger keep_order_expiry after delete on public.orders
for each row execute function public.keep_order_expiry();
create function public.archived_order_expiry(p_number text) returns timestamptz
language sql stable security definer set search_path=pg_catalog,public as $$
  select expires_at from public.order_expiry_receipts
  where number_digest=sha256(convert_to(p_number,'UTF8')) and expires_at <= now()
$$;
revoke all on function public.archived_order_expiry(text) from public,anon,authenticated;
grant execute on function public.archived_order_expiry(text) to service_role;
