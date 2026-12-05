begin;

create or replace function public.crunchyroll_seat_is_in_grace(p_order public.orders)
returns boolean language sql stable set search_path=public,pg_temp as $$
  select coalesce(p_order.service_type::text='crunchyroll' and p_order.payment_status='paid'
    and p_order.status::text not in ('cancelled','suspended','suspended_security')
    and p_order.expires_at<=now() and p_order.expires_at+interval '12 hours'>now(),false)
$$;

create or replace function public.order_holds_inventory_seat(p_order public.orders)
returns boolean language sql stable set search_path=public,pg_temp as $$
  select (p_order.status::text not in ('expired','cancelled')
    and (p_order.expires_at is null or p_order.expires_at>now()))
    or public.crunchyroll_seat_is_in_grace(p_order)
$$;

create or replace function public.crunchyroll_waits_for_rotation(p_account public.email_accounts, p_occupied bigint)
returns boolean language sql stable set search_path=public,pg_temp as $$
  select p_account.service_type::text='crunchyroll' and p_account.account_mode='shared' and p_occupied=0
    and exists (
      select 1 from public.account_assignments assignment join public.orders customer_order on customer_order.id=assignment.order_id
      where assignment.email_account_id=p_account.id and customer_order.payment_status='paid'
        and customer_order.expires_at<=now()-interval '12 hours'
        and (p_account.password_updated_at is null or p_account.password_updated_at<customer_order.expires_at)
    )
$$;

create or replace function public.crunchyroll_reserved_seat(p_order_id uuid)
returns jsonb language sql stable security definer set search_path=public,pg_temp as $$
  select jsonb_build_object('reserved_until', o.expires_at + interval '12 hours')
  from public.orders o
  join public.account_assignments a on a.order_id=o.id and a.released_at is null
  where o.id=p_order_id and public.crunchyroll_seat_is_in_grace(o)
$$;

create or replace function public.claim_order_inventory_seat(p_order public.orders, p_account_id uuid default null)
returns uuid language plpgsql security definer set search_path=public as $$
declare
  v_account_id uuid;
  v_ends_at timestamptz := case when p_order.expires_at > now() then p_order.expires_at
    else now() + make_interval(days=>greatest(coalesce(p_order.duration_days,30),1)) end;
begin
  select ea.id into v_account_id
  from public.email_accounts ea
  cross join lateral (
    select count(*) as occupied, count(*) filter(where o.expires_at is null or o.expires_at>now()) as live_count,
      min(o.expires_at) filter(where o.expires_at>now()) as cohort_start,
      max(o.expires_at) filter(where o.expires_at>now()) as cohort_end
    from public.account_assignments aa
    join public.orders o on o.id = aa.order_id
    where aa.email_account_id = ea.id and aa.released_at is null
      and aa.order_id <> p_order.id
      and public.order_holds_inventory_seat(o)
  ) seats
  where (p_account_id is null or ea.id = p_account_id)
    and ea.store_id = p_order.store_id and ea.service_type = p_order.service_type
    and ea.account_mode = p_order.requested_account_mode
    and ea.is_active and ea.archived_at is null
    and coalesce(ea.integrity_status, 'healthy') = 'healthy'
    and coalesce(ea.operational_status, 'available') = 'available'
    and (ea.subscription_expires_at is null or ea.subscription_expires_at > now())
    and seats.occupied < ea.max_slots
    and (exists (select 1 from public.account_assignments own
      where own.order_id=p_order.id and own.email_account_id=ea.id and own.released_at is null)
      or (not public.crunchyroll_waits_for_rotation(ea, seats.occupied)
        and (ea.service_type::text<>'crunchyroll' or seats.occupied=0 or seats.live_count>0)))
  order by
    case when ea.service_type::text='crunchyroll' and ea.account_mode='shared' then
      case when seats.cohort_start>=v_ends_at-interval '3 days' and seats.cohort_end<=v_ends_at+interval '3 days' then 0
        when seats.occupied=0 then 1 else 2 end
      else 0 end,
    case when ea.service_type::text='crunchyroll' and ea.account_mode='shared'
        and seats.cohort_end is not null then abs(extract(epoch from (seats.cohort_end-v_ends_at))) end,
    (ea.last_provisioned_at is null or ea.last_provisioned_at <= now() - interval '60 seconds') desc,
    seats.occupied, ea.health_score desc, ea.last_provisioned_at asc nulls first, ea.created_at, ea.id
  for update of ea skip locked limit 1;

  if v_account_id is null then return null; end if;

  -- Recheck after locking. The candidate scan may have used an older snapshot.
  if (select count(*) from public.account_assignments aa
      join public.orders o on o.id = aa.order_id
      where aa.email_account_id = v_account_id and aa.released_at is null
        and aa.order_id <> p_order.id and public.order_holds_inventory_seat(o))
    >= (select max_slots from public.email_accounts where id = v_account_id)
  then return null; end if;

  insert into public.account_assignments(order_id, email_account_id)
    values (p_order.id, v_account_id)
    on conflict (order_id) do update set
      email_account_id = excluded.email_account_id, assigned_at = now(), released_at = null;
  update public.email_accounts set last_provisioned_at = now() where id = v_account_id;
  return v_account_id;
end $$;

create or replace function public.assign_crunchyroll_profile()
returns trigger language plpgsql set search_path = public as $$
declare
  account public.email_accounts%rowtype;
  v_number smallint;
  v_occupied bigint;
begin
  if new.released_at is not null then return new; end if;
  -- The account lock serializes competing seat claims.
  select * into account from public.email_accounts
    where id = new.email_account_id for update;
  if account.service_type::text is distinct from 'crunchyroll' then
    new.profile_number := null;
    return new;
  end if;
  if tg_op = 'UPDATE' then
    if old.email_account_id = new.email_account_id
      and old.released_at is null and old.profile_number between 1 and 4
      and not exists (
        select 1 from public.account_assignments aa
        join public.orders o on o.id = aa.order_id
        where aa.email_account_id = new.email_account_id and aa.released_at is null
          and aa.id <> new.id and aa.profile_number = old.profile_number
          and public.order_holds_inventory_seat(o)
      ) then
      return new;
    end if;
  end if;
  if account.account_mode='shared' then
    select count(*) into v_occupied from public.account_assignments a
    join public.orders o on o.id=a.order_id
    where a.email_account_id=account.id and a.released_at is null
      and a.order_id<>new.order_id and public.order_holds_inventory_seat(o);
    if public.crunchyroll_waits_for_rotation(account,v_occupied) then
      raise exception 'A finished Crunchyroll cohort must be rotated before allocating another seat';
    end if;
  end if;
  select n into v_number from generate_series(1,4) n
  where not exists (
    select 1 from public.account_assignments aa
    join public.orders o on o.id = aa.order_id
    where aa.email_account_id = new.email_account_id and aa.released_at is null
      and aa.id is distinct from new.id and aa.profile_number = n
      and public.order_holds_inventory_seat(o)
  ) order by n limit 1;
  if v_number is null then raise exception 'No Crunchyroll profile available for account %', new.email_account_id; end if;
  new.profile_number := v_number;
  return new;
end $$;

create or replace function public.reconcile_account_assignments()
returns table(released_slots integer,expired_orders integer) language plpgsql security definer set search_path=public as $$
begin
  return query
  with due as materialized (
    select id, status::text <> 'cancelled' and (expires_at < now() or status::text = 'expired') as expired
    from public.orders where expires_at < now() or status::text in ('expired','cancelled')
      or payment_status in ('cancelled','refunded')
    for update skip locked
  ), released as (
    update public.account_assignments aa set released_at = now()
    from due join public.orders as current_order on current_order.id=due.id
    where aa.order_id=due.id and aa.released_at is null
      and (not due.expired or not public.crunchyroll_seat_is_in_grace(current_order))
    returning aa.id
  ), changed as (
    update public.orders o set status = 'expired', updated_at = now()
    from due where o.id = due.id and due.expired and o.status::text <> 'expired' returning o.id
  )
  select (select count(*)::integer from released), (select count(*)::integer from changed);
end $$;

create or replace function public.reclaim_expired_account_slots()
returns table(
  email_account_id uuid,
  mailbox_alias text,
  account_mode text,
  released_slots integer,
  active_slots integer
)
language plpgsql security definer set search_path = public as $$
begin
  return query
  with expired as (
    select aa.id as assignment_id, aa.email_account_id, aa.order_id
    from public.account_assignments aa
    join public.orders o on o.id = aa.order_id
    where aa.released_at is null and o.status::text <> 'cancelled'
      and (o.status = 'expired' or o.expires_at <= now())
      and not public.crunchyroll_seat_is_in_grace(o)
    for update of o skip locked
  ),
  released as (
    update public.account_assignments aa
    set released_at = now()
    from expired e
    where aa.id = e.assignment_id
    returning e.email_account_id, e.order_id, aa.id
  ),
  expired_orders as (
    update public.orders o
    set status = 'expired'::text::public.order_status, updated_at = now()
    from released r
    where o.id = r.order_id
    returning o.id
  ),
  grouped as (
    select r.email_account_id, count(*)::integer as released_slots
    from released r group by r.email_account_id
  )
  , affected as (
    select ea.id, ea.mailbox_alias, ea.account_mode, ea.service_type::text as service_type, g.released_slots,
      (select count(*)::integer from public.account_assignments current_assignment
        join public.orders active_order on active_order.id = current_assignment.order_id
        where current_assignment.email_account_id = ea.id and current_assignment.released_at is null
          and public.order_holds_inventory_seat(active_order)
          and not exists (select 1 from released r where r.id = current_assignment.id)) as active_slots,
      (select min(r.id::text) from released r where r.email_account_id = ea.id) as event_id
    from grouped g join public.email_accounts ea on ea.id = g.email_account_id
  ),
  alerts as (
    insert into public.admin_notifications(dedupe_key, category, severity, title, message, source, entity_type, entity_id)
    select 'shared-rotation:' || a.event_id, 'inventory', 'warning',
      case when a.service_type='crunchyroll' then 'دفعة Crunchyroll جاهزة للتدوير' else 'توصية أمنية: تدوير كلمة مرور الحساب المشترك' end,
      a.mailbox_alias || ' • المقاعد النشطة: ' || a.active_slots,
      'inventory-shared-rotation', 'email_account', a.id
    from affected a where a.account_mode = 'shared' and ((a.service_type='crunchyroll' and a.active_slots=0) or (a.service_type<>'crunchyroll' and a.active_slots>0))
    on conflict (dedupe_key) do nothing
  )
  select a.id, a.mailbox_alias, a.account_mode, a.released_slots, a.active_slots from affected a;
end $$;

create or replace function public.archive_expired_email_accounts()
returns integer language plpgsql security definer set search_path = public as $$
declare v_count integer;
begin
  update public.email_accounts ea set is_active = false, archived_at = now(), archive_reason = 'all_subscriptions_expired'
  where ea.is_active and ea.archived_at is null
    and (ea.service_type::text<>'crunchyroll' or ea.account_mode<>'shared' or ea.subscription_expires_at<=now())
    and exists (select 1 from public.account_assignments aa where aa.email_account_id = ea.id)
    and not exists (
      select 1 from public.account_assignments aa join public.orders o on o.id = aa.order_id
      where aa.email_account_id = ea.id and aa.released_at is null
        and (o.expires_at is null or o.expires_at > now() or public.crunchyroll_seat_is_in_grace(o))
    );
  get diagnostics v_count = row_count;
  return v_count;
end $$;

create or replace view public.admin_password_rotation_queue with (security_invoker=true) as
select ea.id, ea.store_id, ea.mailbox_alias, ea.service_type,
       max(o.expires_at) as latest_expired_subscription_at, ea.password_updated_at
from public.email_accounts ea
join public.account_assignments aa on aa.email_account_id = ea.id
join public.orders o on o.id = aa.order_id
where o.expires_at <= now()
  and (ea.service_type::text <> 'crunchyroll' or not exists (
    select 1 from public.account_assignments retained
    join public.orders customer_order on customer_order.id=retained.order_id
    where retained.email_account_id=ea.id and retained.released_at is null
      and public.order_holds_inventory_seat(customer_order)
  ))
group by ea.id
having ea.password_updated_at is null or ea.password_updated_at < max(o.expires_at);


revoke all on function public.crunchyroll_seat_is_in_grace(public.orders),
  public.order_holds_inventory_seat(public.orders),public.crunchyroll_waits_for_rotation(public.email_accounts,bigint),
  public.crunchyroll_reserved_seat(uuid)
  from public,anon,authenticated;
grant execute on function public.crunchyroll_seat_is_in_grace(public.orders),
  public.order_holds_inventory_seat(public.orders),public.crunchyroll_waits_for_rotation(public.email_accounts,bigint),
  public.crunchyroll_reserved_seat(uuid) to service_role;

create or replace function public.store_crunchyroll_cohort_rotation(p_account_id uuid,p_encrypted_password jsonb,p_admin text)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare account public.email_accounts%rowtype;
begin
  select * into account from public.email_accounts where id=p_account_id for update;
  if not found or account.service_type::text<>'crunchyroll' or account.account_mode<>'shared'
    or account.credential_scope in ('google_identity','service_account') or not account.is_active or account.archived_at is not null then
    return jsonb_build_object('code','ROTATION_UNAVAILABLE');
  end if;
  if exists(select 1 from public.account_assignments assignment join public.orders customer_order on customer_order.id=assignment.order_id
      where assignment.email_account_id=account.id and assignment.released_at is null and public.order_holds_inventory_seat(customer_order))
    or not public.crunchyroll_waits_for_rotation(account,0) then
    return jsonb_build_object('code','ROTATION_NOT_READY');
  end if;
  if coalesce(p_encrypted_password->>'alg','')<>'aes-256-gcm' or p_encrypted_password->>'ciphertext' is null then
    return jsonb_build_object('code','INVALID_PASSWORD');
  end if;
  update public.email_accounts set
    encrypted_connection=coalesce(encrypted_connection,'{}'::jsonb)||jsonb_build_object('password',p_encrypted_password),
    password_updated_at=now() where id=account.id;
  insert into public.audit_logs(store_id,actor_type,actor_id,action,entity_type,entity_id)
  values(account.store_id,'admin',p_admin,'crunchyroll_cohort_rotated','email_account',account.id);
  return jsonb_build_object('code','OK');
end $$;

create or replace function public.confirm_password_rotation(p_email_account_id uuid)
returns void language plpgsql security definer set search_path=public,pg_temp as $$
begin
  update public.email_accounts set password_updated_at=now()
    where id=p_email_account_id and not(service_type::text='crunchyroll' and account_mode='shared');
  if not found then raise exception 'rotation confirmation unavailable'; end if;
end $$;

revoke all on function public.store_crunchyroll_cohort_rotation(uuid,jsonb,text) from public,anon,authenticated;
grant execute on function public.store_crunchyroll_cohort_rotation(uuid,jsonb,text) to service_role;

commit;
