begin;
create table public.admin_numbered_accounts (
 id uuid primary key default gen_random_uuid(),
 account_no bigint generated always as identity unique,
 owner_email text not null,
 lookup_key text not null unique,
 email_enc jsonb not null,
 site_enc jsonb,
 password_enc jsonb not null,
 secret_enc jsonb,
 imap_enc jsonb,
 has_totp boolean generated always as (secret_enc is not null) stored,
 updated_at timestamptz not null default now(),
 check(secret_enc is not null or imap_enc is not null)
);
alter table public.admin_numbered_accounts enable row level security;
revoke all on public.admin_numbered_accounts from public, anon, authenticated;
grant select,insert,update,delete on public.admin_numbered_accounts to service_role;
grant usage on sequence public.admin_numbered_accounts_account_no_seq to service_role;
notify pgrst,'reload schema';
commit;
