begin;
set local lock_timeout='3s';

-- Older installs created this table via subscription protection before 042.
alter table public.order_verification_bursts
  add column if not exists updated_at timestamptz not null default now();

create or replace trigger protect_crunchyroll_consent_audit
  before update or delete on public.audit_logs
  for each row execute function public.protect_crunchyroll_consent_audit();

-- Use the already-installed unified evidence recorder for new events only.
create or replace function public.capture_audit_evidence()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.store_order_audit_evidence(new);
  return new;
end $$;
revoke all on function public.capture_audit_evidence() from public,anon,authenticated;
grant execute on function public.capture_audit_evidence() to service_role;
commit;
