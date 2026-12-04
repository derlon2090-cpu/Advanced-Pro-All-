begin;

-- These legacy core tables were created before the restricted-table policy.
alter table public.stores enable row level security;
alter table public.customers enable row level security;
alter table public.email_accounts enable row level security;
alter table public.account_assignments enable row level security;
alter table public.incoming_messages enable row level security;
alter table public.audit_logs enable row level security;
revoke all on table public.stores, public.customers, public.email_accounts,
  public.account_assignments, public.incoming_messages, public.audit_logs
  from public, anon, authenticated;
grant all on table public.stores, public.customers, public.email_accounts,
  public.account_assignments, public.incoming_messages, public.audit_logs
  to service_role;

-- A successful Google token must be claimed once across server instances.
create table if not exists public.recaptcha_token_claims (
  token_hash text primary key check (token_hash ~ '^[a-f0-9]{64}$'),
  claimed_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '15 minutes'
);
alter table public.recaptcha_token_claims enable row level security;
revoke all on table public.recaptcha_token_claims from public, anon, authenticated;
grant all on table public.recaptcha_token_claims to service_role;

-- Lock the order before checking the shared five-attempt phone counter and
-- installing the first binding. Concurrent claimants cannot both succeed.
create or replace function public.claim_order_first_device(
  p_order_id uuid, p_tracking_token text, p_phone_last4 text, p_device jsonb
) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_order public.orders%rowtype;
  v_proof jsonb;
  v_now timestamptz := clock_timestamp();
begin
  select * into v_order from public.orders
    where id = p_order_id and tracking_token = p_tracking_token for update;
  if not found then return jsonb_build_object('code','NOT_FOUND'); end if;
  if v_order.device_bind_token_hash is not null
    or (v_order.locked_device_fingerprint_hash is not null
      and v_order.locked_device_fingerprint_hash is distinct from p_device->>'physical_hash') then
    return jsonb_build_object('code','ALREADY_BOUND');
  end if;
  if v_order.payment_status is distinct from 'paid'
    or v_order.status::text in ('cancelled','failed','suspended_security','expired')
    or (v_order.expires_at is not null and v_order.expires_at <= v_now)
    or v_order.cooldown_until > v_now then
    return jsonb_build_object('code','ORDER_UNAVAILABLE');
  end if;
  if coalesce(p_device->>'token_hash','') !~ '^[a-f0-9]{64}$'
    or coalesce(p_device->>'physical_hash','') !~ '^[a-f0-9]{64}$'
    or coalesce(p_device->>'browser_hash','') !~ '^[a-f0-9]{64}$'
    or jsonb_typeof(p_device->'signals') is distinct from 'object' then
    return jsonb_build_object('code','INVALID_DEVICE');
  end if;
  v_proof := public.verify_order_phone_last4(p_order_id, p_phone_last4);
  if v_proof->>'status' = 'locked' then
    return jsonb_build_object('code','PHONE_LAST4_LOCKED',
      'retry_after',coalesce((v_proof->>'retry_after')::integer,1800));
  end if;
  if v_proof->>'status' = 'invalid' then
    return jsonb_build_object('code','PHONE_LAST4_INVALID',
      'attempts_remaining',coalesce((v_proof->>'attempts_remaining')::integer,0));
  end if;
  if v_proof->>'status' <> 'verified' then
    return jsonb_build_object('code','PHONE_LAST4_UNAVAILABLE');
  end if;
  update public.orders set
    device_bind_token_hash = p_device->>'token_hash',
    locked_device_fingerprint_hash = p_device->>'physical_hash',
    locked_browser_fingerprint_hash = p_device->>'browser_hash',
    locked_device_name = left(coalesce(p_device->>'name','جهاز موثق'),140),
    locked_browser_family = left(coalesce(p_device->>'browser_family',''),80),
    locked_os_name = left(coalesce(p_device->>'os',''),80),
    device_physical_signals = p_device->'signals',
    trusted_browser_hashes = jsonb_build_array(p_device->>'browser_hash'),
    registered_city_hash = p_device->>'city_hash',
    registered_city_name = left(coalesce(p_device->>'city_name',''),100),
    registered_country_code = left(coalesce(p_device->>'country',''),8),
    device_last_seen_at = v_now,
    updated_at = v_now
  where id = p_order_id;
  return jsonb_build_object('code','OK');
end $$;
revoke all on function public.claim_order_first_device(uuid,text,text,jsonb)
  from public, anon, authenticated;
grant execute on function public.claim_order_first_device(uuid,text,text,jsonb)
  to service_role;

-- One active inbound-code window per shared mailbox, with a start time tied
-- to a verified order. Existing windows for the same order are resumable.
create table if not exists public.chatgpt_verification_windows (
  order_id uuid primary key references public.orders(id) on delete cascade,
  email_account_id uuid not null references public.email_accounts(id),
  started_at timestamptz not null,
  expires_at timestamptz not null
);
create index if not exists chatgpt_windows_account_expiry_idx
  on public.chatgpt_verification_windows(email_account_id,expires_at);
alter table public.chatgpt_verification_windows enable row level security;
revoke all on table public.chatgpt_verification_windows from public, anon, authenticated;
grant all on table public.chatgpt_verification_windows to service_role;

create or replace function public.chatgpt_verification_window(
  p_order_id uuid, p_account_id uuid, p_tracking_token text,
  p_binding_hash text, p_start boolean default false
) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_order public.orders%rowtype;
  v_window public.chatgpt_verification_windows%rowtype;
  v_now timestamptz := clock_timestamp();
  v_shared boolean;
begin
  perform 1 from public.email_accounts where id = p_account_id for update;
  if not found then return jsonb_build_object('code','UNAVAILABLE'); end if;
  select * into v_order from public.orders where id = p_order_id
    and tracking_token = p_tracking_token and device_bind_token_hash = p_binding_hash;
  if not found or v_order.acknowledged_at is null
    or v_order.payment_status is distinct from 'paid'
    or v_order.status::text in ('cancelled','failed','suspended_security','expired')
    or (v_order.expires_at is not null and v_order.expires_at <= v_now)
    or not exists (select 1 from public.account_assignments
      where order_id = p_order_id and email_account_id = p_account_id and released_at is null)
  then return jsonb_build_object('code','UNAVAILABLE'); end if;
  select account_mode = 'shared' into v_shared
    from public.email_accounts where id = p_account_id;
  select * into v_window from public.chatgpt_verification_windows
    where order_id = p_order_id and email_account_id = p_account_id and expires_at > v_now;
  if found then return jsonb_build_object('code','OK',
    'started_at',v_window.started_at,'expires_at',v_window.expires_at,'resumed',true); end if;
  if not p_start then return jsonb_build_object('code','START_REQUIRED'); end if;
  if v_shared and exists (select 1 from public.chatgpt_verification_windows
    where email_account_id = p_account_id and order_id <> p_order_id and expires_at > v_now)
  then return jsonb_build_object('code','BUSY'); end if;
  insert into public.chatgpt_verification_windows(order_id,email_account_id,started_at,expires_at)
    values(p_order_id,p_account_id,v_now,v_now + interval '10 minutes')
    on conflict(order_id) do update set email_account_id=excluded.email_account_id,
      started_at=excluded.started_at,expires_at=excluded.expires_at;
  return jsonb_build_object('code','OK','started_at',v_now,
    'expires_at',v_now + interval '10 minutes','resumed',false);
end $$;
revoke all on function public.chatgpt_verification_window(uuid,uuid,text,text,boolean)
  from public, anon, authenticated;
grant execute on function public.chatgpt_verification_window(uuid,uuid,text,text,boolean)
  to service_role;

commit;
