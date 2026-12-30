begin;
-- Some installations provisioned the direct Gmail fields outside migrations.
alter table public.email_accounts
  add column if not exists imap_app_password_enc text,
  add column if not exists imap_last_checked_at timestamptz;

-- One bounded snapshot per order/mailbox pair. Never store a subject, message,
-- credential, provider error, or code (even encrypted) in diagnostics.
create table public.otp_imap_state (
  order_id uuid references public.orders(id) on delete cascade,
  account_id uuid references public.email_accounts(id) on delete cascade,
  sync_at timestamptz not null,
  sync_status text not null check (sync_status ~ '^[a-z_]{1,48}$'),
  rejection_reason text check (rejection_reason ~ '^[a-z_]{1,48}$'),
  parsed_at timestamptz,
  parsed_received_at timestamptz,
  parsed_result text check (parsed_result ~ '^[a-z_]{1,48}$'),
  primary key (order_id,account_id)
);
alter table public.otp_imap_state enable row level security;
revoke all on public.otp_imap_state from public,anon,authenticated;

create function public.record_otp_imap_sync(p_order uuid,p_account uuid,p_started timestamptz,
  p_status text,p_rejection text,p_received timestamptz,p_result text)
returns void language sql security definer set search_path=public,pg_temp as $$
  insert into otp_imap_state as prev
    (order_id,account_id,sync_at,sync_status,rejection_reason,parsed_at,parsed_received_at,parsed_result)
  values (p_order,p_account,p_started,p_status,p_rejection,
    case when p_received is not null then clock_timestamp() end,p_received,p_result)
  on conflict (order_id,account_id) do update set
    sync_at=p_started,sync_status=p_status,rejection_reason=p_rejection,
    parsed_at=case when prev.parsed_received_at is null or p_received>prev.parsed_received_at
      then excluded.parsed_at else prev.parsed_at end,
    parsed_received_at=greatest(prev.parsed_received_at,p_received),
    -- Repeated scans encounter the same receipt. Preserve its original verdict.
    parsed_result=case when p_received>prev.parsed_received_at or prev.parsed_received_at is null
      or (p_received=prev.parsed_received_at and p_result not in ('already_linked','outside_window'))
      then p_result else prev.parsed_result end
  where prev.sync_at<=p_started;
$$;

create function public.otp_imap_diagnostic(p_order uuid)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare links uuid[]; active_since timestamptz; result jsonb;
begin
  select array_agg(x.email_account_id),max(x.assigned_at) into links,active_since
    from account_assignments x join orders o on o.id=x.order_id
    where x.order_id=p_order and x.released_at is null and x.status not in ('expired','revoked')
      and coalesce(x.customer_expires_at,o.expires_at)>clock_timestamp();
  if cardinality(links) is distinct from 1 then
    return '{"link_error":"order_mismatch"}';
  end if;
  select jsonb_build_object(
    'link_error',case when a.service_type is distinct from 'crunchyroll' then 'order_mismatch'
      when nullif(trim(a.imap_app_password_enc),'') is null or nullif(trim(a.mailbox_alias),'') is null then 'no_imap_link'
      when not a.is_active or a.archived_at is not null then 'ineligible_account' end,
    'sync_at',s.sync_at,'sync_status',s.sync_status,'rejection_reason',s.rejection_reason,
    'parsed_at',s.parsed_at,'parsed_received_at',s.parsed_received_at,'parsed_result',s.parsed_result,
    'health_at',a.health_checked_at,'health_error',a.last_imap_error)
    into result from email_accounts a left join otp_imap_state s
      on s.account_id=a.id and s.order_id=p_order and s.sync_at>=active_since
    where a.id=links[1];
  return coalesce(result,'{"link_error":"order_mismatch"}'::jsonb);
end $$;
revoke all on function public.record_otp_imap_sync(uuid,uuid,timestamptz,text,text,timestamptz,text),
  public.otp_imap_diagnostic(uuid) from public,anon,authenticated;
grant execute on function public.record_otp_imap_sync(uuid,uuid,timestamptz,text,text,timestamptz,text),
  public.otp_imap_diagnostic(uuid) to service_role;
commit;
