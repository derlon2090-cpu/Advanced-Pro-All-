-- Shared accounts issue at most one verification request per 15-minute window.
-- Password and email changes remain unavailable to shared customer accounts.

-- This migration predates the subscription-protection migration. Keep the
-- state table available here so a clean migration chain never compiles the
-- function below against a relation that has not been created yet.
create table if not exists public.order_verification_bursts (
  order_id uuid primary key references public.orders(id) on delete cascade,
  attempts timestamptz[] not null default '{}',
  cooldown_until timestamptz,
  last_delivery_id text,
  updated_at timestamptz not null default now()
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
  insert into public.order_verification_bursts(order_id) values (p_order_id) on conflict (order_id) do nothing;
  select * into v_state from public.order_verification_bursts where order_id = p_order_id for update;
  v_now := clock_timestamp();
  if v_state.cooldown_until > v_now then return ceil(extract(epoch from v_state.cooldown_until - v_now))::integer; end if;
  if not p_count_repeat and (p_delivery_id is null or p_delivery_id is not distinct from v_state.last_delivery_id) then return 0; end if;
  select coalesce(array_agg(attempt), '{}') into v_attempts from unnest(v_state.attempts) as attempt where attempt > v_now - interval '15 minutes';
  if cardinality(v_attempts) >= 1 then
    update public.order_verification_bursts set attempts = '{}', cooldown_until = v_now + interval '30 minutes' where order_id = p_order_id;
    insert into public.admin_notifications(dedupe_key, category, severity, title, message, source, entity_type, entity_id)
      values ('verification-burst:' || p_order_id || ':' || extract(epoch from v_now), 'security', 'warning', 'طلب تحقق إضافي لحساب مشترك', 'تم إيقاف إصدار رموز التحقق والموافقات لمدة 30 دقيقة للطلب #' || ltrim(v_order_number, '#'), 'verification-security', 'order', p_order_id)
      on conflict(dedupe_key) do update set is_read=false, read_at=null, updated_at=now();
    return 1800;
  end if;
  update public.order_verification_bursts set attempts = array_append(v_attempts, v_now), cooldown_until = null, last_delivery_id = coalesce(p_delivery_id, last_delivery_id) where order_id = p_order_id;
  return 0;
end $$;

revoke all on function public.check_order_verification_burst(uuid, text, boolean) from public, anon, authenticated;
grant execute on function public.check_order_verification_burst(uuid, text, boolean) to service_role;
