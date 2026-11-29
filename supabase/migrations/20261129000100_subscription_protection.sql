-- Persist the verification window across requests and server instances.
alter table public.admin_notifications
  add column if not exists category text not null default 'system';

create table if not exists public.order_verification_bursts (
  order_id uuid primary key references public.orders(id) on delete cascade,
  attempts timestamptz[] not null default '{}',
  cooldown_until timestamptz,
  last_delivery_id text
);
alter table public.order_verification_bursts enable row level security;
revoke all on public.order_verification_bursts from public, anon, authenticated;

create or replace function public.check_order_verification_burst(
  p_order_id uuid, p_delivery_id text default null, p_count_repeat boolean default true
)
returns integer
language plpgsql security definer set search_path = public as $$
declare
  v_now timestamptz;
  v_state public.order_verification_bursts%rowtype;
  v_attempts timestamptz[];
  v_order_number text;
begin
  select order_number into v_order_number from public.orders where id = p_order_id;
  if not found then return null; end if;

  insert into public.order_verification_bursts(order_id) values (p_order_id)
    on conflict (order_id) do nothing;
  select * into v_state from public.order_verification_bursts
    where order_id = p_order_id for update;
  v_now := clock_timestamp();
  if v_state.cooldown_until > v_now then
    return ceil(extract(epoch from v_state.cooldown_until - v_now))::integer;
  end if;

  if not p_count_repeat and (p_delivery_id is null or
      p_delivery_id is not distinct from v_state.last_delivery_id) then
    return 0;
  end if;

  select coalesce(array_agg(attempt), '{}') into v_attempts
    from unnest(v_state.attempts) as attempt
    where attempt > v_now - interval '15 minutes';
  if cardinality(v_attempts) >= 2 then
    update public.order_verification_bursts
      set attempts = '{}', cooldown_until = v_now + interval '30 minutes'
      where order_id = p_order_id;
    insert into public.admin_notifications(dedupe_key, category, severity, title, message, source, entity_type, entity_id)
      values ('verification-burst:' || p_order_id || ':' || extract(epoch from v_now),
        'security', 'warning', 'طلبات تحقق متكررة لحساب مشترك',
        'تم إيقاف إصدار رموز التحقق والموافقات لمدة 30 دقيقة للطلب #' || ltrim(v_order_number, '#'),
        'verification-security', 'order', p_order_id);
    return 1800;
  end if;

  update public.order_verification_bursts
    set attempts = array_append(v_attempts, v_now), cooldown_until = null,
        last_delivery_id = coalesce(p_delivery_id, last_delivery_id)
    where order_id = p_order_id;
  return 0;
end $$;

revoke all on function public.check_order_verification_burst(uuid, text, boolean) from public, anon, authenticated;
grant execute on function public.check_order_verification_burst(uuid, text, boolean) to service_role;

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
    where aa.released_at is null and (o.status = 'expired' or o.expires_at <= now())
    for update of aa skip locked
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
    select ea.id, ea.mailbox_alias, ea.account_mode, g.released_slots,
      (select count(*)::integer from public.account_assignments current_assignment
        join public.orders active_order on active_order.id = current_assignment.order_id
        where current_assignment.email_account_id = ea.id and current_assignment.released_at is null
          and active_order.status::text in ('active', 'delivered')
          and (active_order.expires_at is null or active_order.expires_at > now())
          and not exists (select 1 from released r where r.id = current_assignment.id)) as active_slots,
      (select min(r.id::text) from released r where r.email_account_id = ea.id) as event_id
    from grouped g join public.email_accounts ea on ea.id = g.email_account_id
  ),
  alerts as (
    insert into public.admin_notifications(dedupe_key, category, severity, title, message, source, entity_type, entity_id)
    select 'shared-rotation:' || a.event_id, 'inventory', 'warning',
      'توصية أمنية: تدوير كلمة مرور الحساب المشترك',
      a.mailbox_alias || ' • المقاعد النشطة: ' || a.active_slots,
      'inventory-shared-rotation', 'email_account', a.id
    from affected a where a.account_mode = 'shared' and a.active_slots > 0
    on conflict (dedupe_key) do nothing
  )
  select a.id, a.mailbox_alias, a.account_mode, a.released_slots, a.active_slots from affected a;
end $$;


create or replace function public.notify_admin_compensation_submitted()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.status::text = 'submitted' and not coalesce(new.device_mismatch_blocked, false) then
    insert into public.admin_notifications(dedupe_key, category, severity, title, message, source, entity_type, entity_id)
    select 'compensation:' || new.id, 'warranty', 'warning', 'طلب تعويض جديد',
      'تم تسجيل طلب تعويض للطلب #' || ltrim(o.order_number, '#'), 'compensation', 'compensation_request', new.id
    from public.orders o where o.id = new.order_id
    on conflict (dedupe_key) do nothing;
  end if;
  return new;
end $$;
revoke all on function public.notify_admin_compensation_submitted() from public, anon, authenticated;
drop trigger if exists notify_admin_compensation_submitted on public.compensation_requests;
create trigger notify_admin_compensation_submitted
after insert on public.compensation_requests
for each row execute function public.notify_admin_compensation_submitted();
