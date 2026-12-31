begin;
-- Change only new waiting windows. Keep existing consent, retry and reveal rules.
do $migration$
declare
  definition text := pg_get_functiondef('public.otp_gate_core(text,uuid,uuid,jsonb)'::regprocedure);
  old_rule text := 'window_seconds:=case when o.primary_login_used then 300 else 180 end;';
  new_rule text := 'window_seconds:=120;';
begin
  -- The private-account variant has the same durations but a different condition.
  if strpos(definition,old_rule)=0 then
    old_rule:='window_seconds:=case when not exclusive_access and o.primary_login_used then 300 else 180 end;';
  end if;
  if strpos(definition,old_rule)>0 then
    execute replace(definition,old_rule,new_rule);
  elsif strpos(definition,new_rule)=0 then
    raise exception 'Unrecognized OTP window rule';
  end if;
end $migration$;

alter table public.email_accounts add column if not exists imap_sync_locked_until timestamptz;

-- Serialize with otp_gate on the account row. A competing poll can immediately
-- return its database snapshot without waiting on another transaction.
create or replace function public.claim_imap_sync_slot(p_account_id uuid,p_cooldown_seconds int default 12)
returns boolean language plpgsql security invoker set search_path=public,pg_temp as $$
declare
  stamp timestamptz;
  cooldown int:=least(15,greatest(12,coalesce(p_cooldown_seconds,12)));
begin
  perform 1 from email_accounts where id=p_account_id and service_type='crunchyroll'
    and is_active and archived_at is null for update skip locked;
  if not found then return false; end if;
  stamp:=clock_timestamp();
  update email_accounts set imap_sync_locked_until=stamp+make_interval(secs=>cooldown),
    imap_last_checked_at=stamp
  where id=p_account_id and (imap_sync_locked_until is null or imap_sync_locked_until<=stamp)
    and (imap_last_checked_at is null or imap_last_checked_at<stamp-interval '12 seconds')
    and exists(select from otp_sessions where account_id=p_account_id and order_id is not null
      and status='waiting' and sealed is null and code_received_at is null
      and started_at<=stamp and expires_at>stamp and started_at>stamp-interval '120 seconds');
  return found;
end $$;
revoke all on function public.claim_imap_sync_slot(uuid,int) from public,anon,authenticated;
grant execute on function public.claim_imap_sync_slot(uuid,int) to service_role;
commit;
