begin;

-- Match the reset login to the original TV's normalized name and location.
-- The encrypted mailbox payload is parsed by the API; its fingerprint is
-- SHA-256(category, normalized device name, normalized location).
create or replace function public.crunchyroll_tv_reset_screen_check(
  p_order_id uuid, p_account_id uuid, p_token text, p_binding_hash text,
  p_message_id uuid, p_fingerprint text, p_name text, p_category text
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_order public.orders%rowtype;
  v_account public.email_accounts%rowtype;
  v_session public.service_reauth_sessions%rowtype;
  v_message public.crunchyroll_mailbox_messages%rowtype;
  v_now timestamptz := clock_timestamp();
  v_ref text;
  v_recorded boolean := false;
begin
  select * into v_account from public.email_accounts where id=p_account_id for update;
  if not found then return jsonb_build_object('code','SEAT_UNAVAILABLE'); end if;
  select * into v_order from public.orders where id=p_order_id and tracking_token=p_token for update;
  if not found or v_order.device_bind_token_hash is distinct from p_binding_hash
    or v_order.crunchyroll_tv_reset_count<>1
    or v_order.crunchyroll_tv_reset_expected_fingerprint is null
    or v_order.bound_stream_device_type is distinct from 'tv'
    or not exists (select 1 from public.account_assignments
      where order_id=p_order_id and email_account_id=p_account_id and released_at is null)
  then return jsonb_build_object('code','SEAT_UNAVAILABLE'); end if;
  select * into v_session from public.service_reauth_sessions
    where order_id=p_order_id and email_account_id=p_account_id
      and service_type='crunchyroll' and closed_at is null and expires_at>v_now
      and started_at>=v_order.crunchyroll_tv_reset_at
    order by started_at desc limit 1;
  if not found then return jsonb_build_object('code','REAUTH_REQUIRED'); end if;
  select * into v_message from public.crunchyroll_mailbox_messages
    where email_account_id=p_account_id and received_at>=v_session.started_at
      and expires_at>v_now order by received_at desc,id desc limit 1;
  if not found or v_message.id is distinct from p_message_id
  then return jsonb_build_object('code','MAIL_CHANGED'); end if;
  if p_fingerprint is null
  then return jsonb_build_object('code','SCREEN_UNVERIFIED'); end if;
  if p_category='tv' and p_fingerprint=v_order.crunchyroll_tv_reset_expected_fingerprint
  then return jsonb_build_object('code','MATCH'); end if;

  -- A shared mailbox message can belong to another subscriber. Reject it
  -- without attributing a violation unless ownership is certain.
  if v_account.account_mode is distinct from 'private' or exists (
    select 1 from public.account_assignments a join public.orders o on o.id=a.order_id
    where a.email_account_id=p_account_id and a.released_at is null and o.id<>p_order_id
      and o.bound_stream_device_fingerprint=p_fingerprint
  ) then return jsonb_build_object('code','SCREEN_UNVERIFIED'); end if;

  v_ref := 'crunchyroll-tv-reset-mail:'||p_message_id::text;
  if not exists (select 1 from public.customer_evidence_logs
    where order_id=p_order_id and source_ref=v_ref and is_violation) then
    perform public.record_customer_evidence(p_order_id,'EXACT_SCREEN_MISMATCH',
      'حجب إعادة الدخول من شاشة مختلفة بعد التصفير',
      'رسالة دخول شاشة مختلفة عن الشاشة الموثّقة قبل التصفير: '||coalesce(left(p_name,100),'شاشة غير معروفة'),
      jsonb_build_object('expected_fingerprint',v_order.crunchyroll_tv_reset_expected_fingerprint,
        'attempted_fingerprint',p_fingerprint,'attempted_name',left(p_name,100),
        'category',p_category),null,null,true,v_ref);
    v_recorded := true;
  end if;
  return jsonb_build_object('code','EXACT_SCREEN_MISMATCH',
    'approved_screen',coalesce(v_order.bound_stream_device_name,'شاشة التلفاز الموثّقة'),
    'attempted_screen',left(p_name,100),'recorded_violation',v_recorded,
    'can_swap_screen',false,'screen_swap_used',true,'attempt_id',p_message_id);
end $$;

revoke all on function public.crunchyroll_tv_reset_screen_check(uuid,uuid,text,text,uuid,text,text,text)
  from public,anon,authenticated;
grant execute on function public.crunchyroll_tv_reset_screen_check(uuid,uuid,text,text,uuid,text,text,text)
  to service_role;

-- A grant restores one self-reset opportunity without releasing or adding an
-- account assignment. Previous grants and resets remain in the audit trail.
create or replace function public.admin_grant_crunchyroll_tv_reset(
  p_order_id uuid, p_reason text
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_order public.orders%rowtype;
  v_now timestamptz := clock_timestamp();
begin
  if length(btrim(coalesce(p_reason,'')))<5
  then return jsonb_build_object('code','REASON_REQUIRED'); end if;
  select * into v_order from public.orders where id=p_order_id for update;
  if not found then return jsonb_build_object('code','ORDER_NOT_FOUND'); end if;
  if v_order.service_type::text is distinct from 'crunchyroll'
  then return jsonb_build_object('code','WRONG_SERVICE'); end if;
  if v_order.crunchyroll_tv_reset_count<>1
  then return jsonb_build_object('code','TV_RESET_NOT_USED'); end if;
  if v_order.bound_stream_device_type is distinct from 'tv'
    or v_order.bound_stream_device_fingerprint is null
    or v_order.crunchyroll_tv_reset_expected_fingerprint is not null
  then return jsonb_build_object('code','TV_SCREEN_NOT_VERIFIED'); end if;
  update public.orders set crunchyroll_tv_reset_count=0,updated_at=v_now
    where id=p_order_id;
  insert into public.audit_logs(store_id,actor_type,action,entity_type,entity_id,metadata)
    values(v_order.store_id,'admin','crunchyroll_tv_reset_granted','order',p_order_id,
      jsonb_build_object('reason',left(btrim(p_reason),1000),
        'screen_name',v_order.bound_stream_device_name,
        'screen_fingerprint',v_order.bound_stream_device_fingerprint,
        'granted_at',v_now));
  return jsonb_build_object('code','OK');
end $$;

revoke all on function public.admin_grant_crunchyroll_tv_reset(uuid,text)
  from public,anon,authenticated;
grant execute on function public.admin_grant_crunchyroll_tv_reset(uuid,text)
  to service_role;

commit;
