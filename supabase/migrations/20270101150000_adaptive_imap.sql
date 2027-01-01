begin;
-- Treat client cooldowns as hints. Age, eligibility and ownership are DB facts.
create or replace function public.claim_imap_sync_slot(p_account_id uuid,p_cooldown_seconds int default 12)
returns boolean language plpgsql security invoker set search_path=public,pg_temp as $$
declare
  stamp timestamptz;
  opened timestamptz;
  last_scan timestamptz;
  locked_until timestamptz;
  cooldown int;
begin
  select imap_last_checked_at,imap_sync_locked_until into last_scan,locked_until
    from email_accounts where id=p_account_id and service_type='crunchyroll'
    and is_active and archived_at is null for update skip locked;
  if not found then return false; end if;
  stamp:=clock_timestamp();
  select started_at into opened from otp_sessions where account_id=p_account_id
    and order_id is not null and status='waiting' and sealed is null and code_received_at is null
    and started_at<=stamp and expires_at>stamp and started_at>stamp-interval '120 seconds';
  if not found then return false; end if;
  cooldown:=case when stamp<opened+interval '30 seconds' then 9 else 15 end;
  -- A fresh window may supersede an older cooldown after five seconds.
  -- A second poll in the SAME window never gets that exception.
  if last_scan is not null and last_scan<opened then
    if last_scan>stamp-interval '5 seconds' then return false; end if;
  elsif locked_until>stamp or last_scan>stamp-make_interval(secs=>cooldown) then
    return false;
  end if;
  update email_accounts set imap_sync_locked_until=stamp+make_interval(secs=>cooldown),
    imap_last_checked_at=stamp where id=p_account_id;
  return found;
end $$;
revoke all on function public.claim_imap_sync_slot(uuid,int) from public,anon,authenticated;
grant execute on function public.claim_imap_sync_slot(uuid,int) to service_role;
commit;
