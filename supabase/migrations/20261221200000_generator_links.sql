begin;
create table public.admin_generator_links (
 id uuid primary key default gen_random_uuid(),
 owner_email text not null,
 token_digest text not null unique,
 token_enc jsonb not null,
 created_at timestamptz not null default now(),
 expires_at timestamptz not null
);
create index generator_owner_expiry on public.admin_generator_links(owner_email,expires_at);
alter table public.admin_generator_links enable row level security;
revoke all on public.admin_generator_links from public,anon,authenticated;
grant select,insert,delete on public.admin_generator_links to service_role;
do $guard$ begin
if exists(select 1 from pg_namespace where nspname='cron') then
perform cron.schedule('advpro-expired-generators','17 * * * *',$$delete from public.admin_generator_links where expires_at<=now()$$);
end if;
end $guard$;
notify pgrst,'reload schema';
commit;
