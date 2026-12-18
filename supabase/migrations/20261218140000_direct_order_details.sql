-- Preserve each deployed function's payment, binding and vault checks.
-- Only remove the legacy order-page acknowledgment predicate.
do $direct_details$
declare
  fn record;
  revised text;
begin
  for fn in
    select pg_get_functiondef(p.oid) as definition
    from pg_proc p
    where p.pronamespace = 'public'::regnamespace
      and p.prokind = 'f'
      and p.proname in (
        'chatgpt_verification_window', 'crunchyroll_seat',
        'crunchyroll_tv_self_reset', 'consume_crunchyroll_tv_reset_approval',
        'crunchyroll_approval_recovery', 'crunchyroll_tv_reset_recovery',
        'execute_protected_tv_reset', 'crunchyroll_approval_window',
        'crunchyroll_approval_window_v2'
      )
      and p.prosrc like '%acknowledged_at%'
  loop
    revised := regexp_replace(fn.definition, 'or (seat|v_order|o)\.acknowledged_at is null', '', 'g');
    if revised like '%acknowledged_at%' then
      raise exception 'Unexpected order acknowledgment predicate';
    end if;
    execute revised;
  end loop;
end
$direct_details$;
