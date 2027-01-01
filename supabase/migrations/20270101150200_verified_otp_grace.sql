begin;
-- Only independent, pre-existing evidence can bind an earlier message.
-- A browser claim, a raw email header or an IMAP polling context cannot supply this proof.
create or replace function public.verified_otp_grace(
  p_account uuid,p_order uuid,p_start timestamptz,p_arrived timestamptz,p_mail jsonb
) returns boolean language sql security invoker set search_path=public,pg_temp as $$
  select p_mail->>'kind'='login_otp' and p_mail->>'message_id' ~ '^[0-9a-f]{64}$'
    and p_arrived>=p_start-interval '25 seconds' and p_arrived<p_start
    and exists(
      select from mail_security_events m
      join device_access_events v on v.id=m.linked_event_id
      join device_access_events i on i.vault_event_id=v.id
      join orders o on o.id=i.order_id
      where m.email_account_id=p_account and m.provider_message_id=p_mail->>'message_id'
        and m.event_type='login_otp' and m.verdict='MATCH'
        and m.attribution_basis='verified_session_proof' and m.mail_received_at=p_arrived
        and m.suspected_order_id=p_order and m.received_at<=p_start
        and v.account_id=p_account and v.order_id=p_order and v.decision='vault_opened'
        and v.vault_opened_at<=p_arrived and v.session_proof_hash ~ '^[0-9a-f]{64}$'
        and i.account_id=p_account and i.order_id=p_order and i.decision='session_intent'
        and i.session_intent_at=p_start and i.session_proof_hash=v.session_proof_hash
        and i.otp_delivered_at is null and i.closed_at is null
        and i.observed_family=p_mail->>'family' and i.observed_family<>'other'
        and i.observed_family=o.bound_stream_device_type::text
        and i.country_code=p_mail->>'country' and i.country_code=upper(o.registered_country_code)
    )
    and not exists(
      select from device_access_events other where other.account_id=p_account
        and other.order_id<>p_order and other.decision in ('session_intent','busy_intent','cancelled_intent')
        and other.session_intent_at>=p_start-interval '25 seconds'
    )
    and not exists(
      select from otp_sessions other where other.account_id=p_account and other.order_id<>p_order
        and other.started_at<=p_start and other.expires_at>p_start-interval '25 seconds'
    );
$$;
revoke all on function public.verified_otp_grace(uuid,uuid,timestamptz,timestamptz,jsonb)
  from public,anon,authenticated,service_role;

-- Keep the account lock, one-use receipt INSERT, original arrival timestamp,
-- binding checks and approval pipeline of the installed gate, including private seats.
do $migration$
declare
  definition text:=pg_get_functiondef('public.otp_gate_core(text,uuid,uuid,jsonb)'::regprocedure);
  prior text:='elsif live and arrived>=s.started_at and arrived<=t and arrived<s.expires_at';
  replacement text:='elsif live and (arrived>=s.started_at or
      (s.status=''waiting'' and s.code_received_at is null and s.sealed is null
       and public.verified_otp_grace(p_account,s.order_id,s.started_at,arrived,p_data)))
    and arrived<=t and arrived<s.expires_at';
begin
  if strpos(definition,prior)>0 then
    execute replace(definition,prior,replacement);
  elsif strpos(definition,replacement)=0 then
    raise exception 'Unexpected OTP gate timing predicate';
  end if;
end $migration$;
commit;
