begin;
-- The caller holds the mailbox lock and has already claimed the unique message
-- digest in otp_receipts. Keep the real Gmail INTERNALDATE for expiry and audit.
create or replace function public.verified_otp_grace(
  p_account uuid,p_order uuid,p_start timestamptz,p_arrived timestamptz,p_mail jsonb
) returns boolean language sql security invoker set search_path=pg_catalog,public,pg_temp as $$
  select p_mail->>'kind'='login_otp' and p_mail->>'message_id' ~ '^[0-9a-f]{64}$'
    and p_arrived>=p_start-interval '10 seconds' and p_arrived<p_start
    and p_mail->>'browser'='false' and p_mail->>'country' ~ '^[A-Z]{2}$'
    and exists (
      select from otp_sessions s
      join orders o on o.id=s.order_id
      join account_assignments x on x.order_id=s.order_id and x.email_account_id=s.account_id
      join device_access_events i on i.order_id=s.order_id and i.account_id=s.account_id
        and i.decision='session_intent' and i.session_intent_at=s.started_at
      join device_access_events v on v.id=i.vault_event_id
      join device_access_events d on d.id=i.declaration_event_id
      where s.account_id=p_account and s.order_id=p_order and s.started_at=p_start
        and s.status='waiting' and s.code_received_at is null and s.sealed is null
        and s.expires_at>clock_timestamp() and s.binding=o.device_bind_token_hash
        and x.released_at is null and x.status not in ('expired','revoked')
        and x.assigned_at<=v.vault_opened_at
        and i.otp_delivered_at is null and i.closed_at is null
        and i.session_proof_hash ~ '^[a-f0-9]{64}$'
        and i.physical_core_hash=coalesce(o.locked_device_fingerprint_hash,o.device_bind_token_hash)
        and coalesce(o.proof_verdict,'')<>'CONFLICT'
        and i.country_code=p_mail->>'country' and i.country_code=upper(o.registered_country_code)
        and v.account_id=p_account and v.order_id=p_order and v.decision='vault_opened'
        and v.vault_opened_at between p_start-interval '10 minutes' and p_arrived
        and v.country_code=i.country_code and v.physical_core_hash=i.physical_core_hash
        and i.session_proof_hash=v.session_proof_hash
        and d.account_id=p_account and d.order_id=p_order and d.decision='declaration_locked'
        and d.declaration_locked_at=o.device_locked_at and i.declaration_locked_at=o.device_locked_at
        and d.declaration_locked_at<=p_arrived and d.session_proof_hash=i.session_proof_hash
        and d.physical_core_hash=i.physical_core_hash
        -- The viewing app must match the locked selection. A bound Android
        -- customer's desktop-mode browser can independently report Linux.
        and p_mail->>'family'=o.bound_stream_device_type::text
        and p_mail->>'family'=o.declared_device_category and p_mail->>'family'<>'other'
        and (i.observed_family=p_mail->>'family' or
          (i.observed_family='linux' and p_mail->>'family'='android'))
        and (
          exists (select from mail_security_events m
            where m.email_account_id=p_account and m.provider_message_id=p_mail->>'message_id'
              and m.event_type='login_otp' and m.verdict='MATCH'
              and m.attribution_basis='verified_session_proof' and m.linked_event_id=v.id
              and m.mail_received_at=p_arrived and m.received_at<=p_start and m.suspected_order_id=p_order)
          or (
            -- On-demand Gmail first sees mail AFTER request. Only an authenticated
            -- IMAP scan, never a webhook or browser-supplied time, uses this path.
            p_mail->>'imap_uid' ~ '^[1-9][0-9]{0,9}$'
            and not exists(select from mail_security_events m where m.provider_message_id=p_mail->>'message_id')
          )
        )
    )
    and not exists (
      select from device_access_events other where other.account_id=p_account
        and other.order_id<>p_order and (
          (other.decision in ('session_intent','busy_intent','cancelled_intent')
            and other.session_intent_at>=p_start-interval '25 seconds')
          or (other.decision='vault_opened' and other.vault_opened_at>=p_start-interval '10 minutes')
          or (other.decision='declaration_locked' and other.declaration_locked_at>=p_start-interval '10 minutes')
        )
    )
    and not exists (
      select from otp_sessions other where other.account_id=p_account and other.order_id<>p_order
        and other.expires_at>p_start-interval '25 seconds'
    );
$$;
revoke all on function public.verified_otp_grace(uuid,uuid,timestamptz,timestamptz,jsonb)
  from public,anon,authenticated,service_role;
commit;
