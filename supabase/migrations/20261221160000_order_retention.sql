-- Retention runs in PostgreSQL even if no dashboard is open.
begin;
set local lock_timeout='5s';
alter table public.orders
  add column archived_at timestamptz,
  add column archive_reason text check (archive_reason in ('manual','expired')),
  add column archive_note text,
  add column purge_at timestamptz,
  add column pre_archive_status public.order_status,
  add column restored_expiry timestamptz,
  add constraint order_archive_complete check (
    (archived_at is null and archive_reason is null and purge_at is null and pre_archive_status is null)
    or (archived_at is not null and archive_reason is not null and purge_at is not null
        and pre_archive_status is not null and purge_at>archived_at)
  );
create index orders_archive_due on public.orders(purge_at) where purge_at is not null;

-- Do not allow background fulfillment to reactivate a hidden order. Restore the
-- original subscription clock, without adding any days spent in the archive.
create function public.keep_archived_order_inactive() returns trigger
language plpgsql set search_path=public,pg_temp as $$
begin
  if new.archived_at is not null then
    if new.status::text not in ('cancelled','expired','suspended_security','failed') then
      new.status:=case when new.archive_reason='expired' then 'expired'::public.order_status else 'suspended'::public.order_status end;
    end if;
    new.starts_at:=old.starts_at;
    new.expires_at:=old.expires_at;
    new.warranty_expires_at:=old.warranty_expires_at;
  elsif old.archived_at is not null then
    new.starts_at:=old.starts_at;
    new.expires_at:=old.expires_at;
    new.warranty_expires_at:=old.warranty_expires_at;
  elsif new.expires_at is distinct from old.expires_at then
    new.restored_expiry:=null;
  end if;
  return new;
end $$;
create trigger zz_archive_clock before update on public.orders
for each row execute function public.keep_archived_order_inactive();

create function public.admin_order_archive(p_id uuid,p_action text,p_reason text default null) returns text
language plpgsql security definer set search_path=public,pg_temp as $$
declare o public.orders%rowtype; ts timestamptz;
begin
  select * into o from public.orders where id=p_id for update;
  if not found then return 'missing'; end if;
  ts:=clock_timestamp();
  if p_action='archive' then
    if o.archived_at is not null then return 'already_archived'; end if;
    update public.orders set pre_archive_status=status, status=case when status::text in ('cancelled','expired','suspended_security','failed') then status else 'suspended'::public.order_status end,
      archived_at=ts, archive_reason='manual', archive_note=nullif(left(trim(p_reason),240),''), purge_at=ts+interval '10 days',updated_at=ts
      where id=p_id;
    return 'archived';
  elsif p_action='restore' then
    if o.archived_at is null then return 'not_archived'; end if;
    if o.purge_at<=ts then return 'too_late'; end if;
    update public.orders set archived_at=null,archive_reason=null,archive_note=null,purge_at=null,pre_archive_status=null,
      status=case
        when o.payment_status in ('refunded','cancelled') or o.status::text='cancelled' then 'cancelled'::public.order_status
        when o.status::text='suspended_security' then o.status
        when o.expires_at<=ts and o.pre_archive_status::text in ('active','delivered','expired') then 'expired'::public.order_status
        else o.pre_archive_status end,
      restored_expiry=case when o.expires_at<=ts then o.expires_at end,updated_at=ts
      where id=p_id;
    return 'restored';
  end if;
  return 'invalid';
end $$;

create function public.run_order_retention() returns void
language plpgsql security definer set search_path=public,pg_temp as $$
declare ts timestamptz:=clock_timestamp(); victim uuid;
begin
  with due as (
    select id from public.orders where archived_at is null
      and status::text in ('active','delivered','expired')
      and expires_at<=ts-interval '30 days' and restored_expiry is distinct from expires_at
      order by expires_at,id limit 200 for update skip locked
  )
  update public.orders o set pre_archive_status=o.status,status='expired',archive_reason='expired',
    archived_at=ts,purge_at=ts+interval '30 days',updated_at=ts
    from due where due.id=o.id;

  for victim in select id from public.orders where purge_at<=ts and archived_at is not null
      order by purge_at,id limit 200 for update skip locked loop
    begin
      delete from public.security_notifications where order_id=victim;
      delete from public.account_assignments where order_id=victim;
      delete from public.order_invite_rewards where referrer_order_id=victim;
      delete from public.unused_coupons where assigned_to=victim;
      delete from public.admin_notifications where entity_id=victim and entity_type='order';
      delete from public.orders where id=victim and purge_at<=ts;
    exception when foreign_key_violation then
      raise warning 'Order retention blocked by a dependent record: %',victim;
    end;
  end loop;
end $$;
revoke all on function public.admin_order_archive(uuid,text,text),public.run_order_retention(),public.keep_archived_order_inactive() from public,anon,authenticated;
grant execute on function public.admin_order_archive(uuid,text,text) to service_role;
do $schedule$
begin
  if exists(select 1 from pg_extension where extname='pg_cron') then
    perform cron.schedule('advpro-order-retention','* * * * *','select public.run_order_retention()');
  end if;
end $schedule$;
notify pgrst,'reload schema';
commit;
