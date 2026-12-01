-- Central inbound verification inbox and single-use Salla OAuth refresh locking.
-- Sensitive codes, confirmation URLs and OAuth tokens are encrypted by the app before storage.

create table if not exists public.salla_oauth_credentials (
  singleton boolean primary key default true check (singleton),
  merchant_id text,
  merchant_name text,
  encrypted_tokens jsonb not null,
  access_expires_at timestamptz not null,
  refresh_expires_at timestamptz not null,
  refresh_lock_until timestamptz,
  status text not null default 'connected' check (status in ('connected', 'refreshing', 'error', 'disconnected')),
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create or replace function public.claim_salla_oauth_refresh(p_lock_seconds integer default 45)
returns setof public.salla_oauth_credentials
language plpgsql security definer set search_path = public as $$
begin
  return query
  update public.salla_oauth_credentials
     set refresh_lock_until = now() + make_interval(secs => least(greatest(p_lock_seconds, 15), 120)),
         status = 'refreshing', updated_at = now()
   where singleton = true
     and (refresh_lock_until is null or refresh_lock_until < now())
  returning *;
end $$;

create table if not exists public.inbound_verification_messages (
  id uuid primary key default gen_random_uuid(),
  provider_message_id text not null unique,
  target_account_email text not null,
  source_gmail text,
  sender_domain text,
  service_type text not null check (service_type in ('gmail', 'crunchyroll', 'chatgpt', 'other')),
  message_type text not null check (message_type in ('forwarding_confirmation', 'verification_code', 'login_approval', 'other')),
  encrypted_payload jsonb,
  auto_confirm_status text not null default 'not_applicable' check (auto_confirm_status in ('not_applicable', 'pending', 'confirmed', 'manual_required', 'failed')),
  auto_confirm_http_status integer,
  received_at timestamptz not null default now(),
  confirmed_at timestamptz,
  expires_at timestamptz not null default now() + interval '24 hours',
  created_at timestamptz not null default now()
);
create index if not exists inbound_verification_target_idx on public.inbound_verification_messages(target_account_email, received_at desc);
create index if not exists inbound_verification_radar_idx on public.inbound_verification_messages(message_type, received_at desc);

alter table public.salla_oauth_credentials enable row level security;
alter table public.inbound_verification_messages enable row level security;
revoke all on public.salla_oauth_credentials from public;
revoke all on public.inbound_verification_messages from public;
revoke all on function public.claim_salla_oauth_refresh(integer) from public;
