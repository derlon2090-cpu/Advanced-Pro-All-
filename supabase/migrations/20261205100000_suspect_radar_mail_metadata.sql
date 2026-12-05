-- Keep provider alert metadata structured and private for account-owner review.
alter table public.mail_security_events
  add column if not exists event_metadata jsonb not null default '{}'::jsonb;

drop function if exists public.record_mail_security_event(text, uuid, text, text, text);
create function public.record_mail_security_event(
  p_provider_message_id text, p_email_account_id uuid, p_event_type text,
  p_sender_domain text default null, p_subject_hash text default null,
  p_event_metadata jsonb default '{}'::jsonb
) returns table(event_id uuid, suspected_order_id uuid)
language plpgsql security definer set search_path = public as $$
declare v_order_id uuid; v_event_id uuid;
begin
  select pae.order_id into v_order_id
  from public.portal_activity_events pae
  join public.account_assignments aa on aa.order_id = pae.order_id
  where aa.email_account_id = p_email_account_id
    and aa.released_at is null
    and pae.occurred_at >= now() - interval '30 minutes'
    and pae.activity_type in ('account_details_viewed', 'account_email_copied')
  order by pae.occurred_at desc limit 1;

  insert into public.mail_security_events(
    provider_message_id, email_account_id, event_type, suspected_order_id,
    attribution_basis, sender_domain, subject_hash, event_metadata
  ) values (
    p_provider_message_id, p_email_account_id, left(p_event_type, 60), v_order_id,
    case when v_order_id is null then 'no_recent_portal_activity'
         else 'latest_verified_portal_activity_within_30_minutes_review_only' end,
    left(p_sender_domain, 255), p_subject_hash,
    coalesce(p_event_metadata, '{}'::jsonb)
  ) on conflict(provider_message_id) do update set provider_message_id = excluded.provider_message_id
  returning id into v_event_id;

  update public.email_accounts set
    integrity_status = case when p_event_type in ('password_changed', 'email_changed', 'logout_all') then 'rotation_required' else 'review_required' end,
    integrity_alerted_at = now()
  where id = p_email_account_id;

  return query select v_event_id, v_order_id;
end $$;
revoke all on function public.record_mail_security_event(text, uuid, text, text, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.record_mail_security_event(text, uuid, text, text, text, jsonb)
  to service_role;
