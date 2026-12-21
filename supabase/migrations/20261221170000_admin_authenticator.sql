begin;
create table public.admin_authenticator_entries (
 id uuid primary key default gen_random_uuid(),
 owner_email text not null,
 site text not null check(length(site) between 1 and 120),
 account_label text not null check(length(account_label) between 1 and 180),
 secret_enc jsonb,
 imap_enc jsonb,
 has_totp boolean generated always as (secret_enc is not null) stored,
 has_imap boolean generated always as (imap_enc is not null) stored,
 updated_at timestamptz not null default now(),
 check(secret_enc is not null or imap_enc is not null)
);
create unique index admin_authenticator_site_account on public.admin_authenticator_entries(owner_email,lower(site),lower(account_label));
alter table public.admin_authenticator_entries enable row level security;
revoke all on public.admin_authenticator_entries from public, anon, authenticated;
grant select,insert,update,delete on public.admin_authenticator_entries to service_role;
notify pgrst,'reload schema';
commit;
