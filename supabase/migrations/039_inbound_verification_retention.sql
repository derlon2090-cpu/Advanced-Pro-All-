-- Keep encrypted inbound verification bodies only for their 24-hour retention window.
-- This extends the existing cleanup job without changing its public return shape.

create index if not exists inbound_verification_expiry_idx
  on public.inbound_verification_messages(expires_at);

create or replace function public.cleanup_expired_mail_metadata()
returns table(deleted_mail_logs integer, deleted_messages integer)
language plpgsql security definer set search_path = public as $$
declare
  v_logs integer;
  v_messages integer;
  v_crunchyroll integer;
  v_inbound integer;
begin
  delete from public.mail_delivery_logs where expires_at <= now();
  get diagnostics v_logs = row_count;

  delete from public.incoming_messages where retention_expires_at <= now();
  get diagnostics v_messages = row_count;

  delete from public.crunchyroll_mailbox_messages where expires_at <= now();
  get diagnostics v_crunchyroll = row_count;

  delete from public.inbound_verification_messages where expires_at <= now();
  get diagnostics v_inbound = row_count;

  return query select v_logs, v_messages + v_crunchyroll + v_inbound;
end $$;

revoke all on function public.cleanup_expired_mail_metadata() from public;
