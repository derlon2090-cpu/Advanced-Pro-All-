begin;

create or replace function public.crunchyroll_seat_is_in_grace(p_order public.orders)
returns boolean language sql stable set search_path=public,pg_temp as $$
  select coalesce(p_order.service_type::text='crunchyroll' and p_order.payment_status='paid'
    and p_order.status::text not in ('cancelled','suspended','suspended_security')
    and p_order.expires_at<=now() and p_order.expires_at+interval '48 hours'>now(),false)
$$;

create or replace function public.crunchyroll_reserved_seat(p_order_id uuid)
returns jsonb language sql stable security definer set search_path=public,pg_temp as $$
  select jsonb_build_object('reserved_until', o.expires_at + interval '48 hours')
  from public.orders o
  join public.account_assignments a on a.order_id=o.id and a.released_at is null
  where o.id=p_order_id and public.crunchyroll_seat_is_in_grace(o)
$$;

-- A completed group cannot be handed to new customers until the operator
-- confirms removal of the previous devices at the provider.
create or replace function public.crunchyroll_waits_for_rotation(p_account public.email_accounts, p_occupied bigint)
returns boolean language sql stable set search_path=public,pg_temp as $$
  select p_account.service_type::text='crunchyroll' and p_account.account_mode='shared' and p_occupied=0 and exists (
    select from public.account_assignments a join public.orders o on o.id=a.order_id
    where a.email_account_id=p_account.id and a.reassigned_at is null and o.payment_status='paid'
      and o.status::text<>'cancelled' and o.expires_at<=now()-interval '48 hours'
      and a.status<>'revoked'
  )
$$;

create or replace function public.reset_crunchyroll_seats(p_account_id uuid,p_admin text,p_sessions_removed boolean,p_order_id uuid default null)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare
  account public.email_accounts;
  released integer;
  deadline timestamptz;
begin
  if p_sessions_removed is not true then return '{"code":"CONFIRM_REQUIRED"}'; end if;
  select * into account from public.email_accounts where id=p_account_id for update;
  if not found or account.service_type::text<>'crunchyroll' or account.account_mode<>'shared' or account.max_slots<>4 or account.archived_at is not null then
    return '{"code":"INVALID_ACCOUNT"}';
  end if;
  if p_order_id is not null and not exists(select from public.account_assignments
    where email_account_id=p_account_id and order_id=p_order_id and reassigned_at is null and profile_number between 1 and 4)
    then return '{"code":"EMPTY"}'; end if;
  -- Serialize with renewal, extensions and allocation. Never skip a locked customer.
  perform 1 from public.account_assignments a join public.orders o on o.id=a.order_id
    where a.email_account_id=p_account_id and a.reassigned_at is null
    order by o.id for update of a,o nowait;
  if exists(select from public.account_assignments a join public.orders o on o.id=a.order_id
    where a.email_account_id=p_account_id and (p_order_id is null or a.order_id=p_order_id) and a.released_at is null
      and o.status::text<>'cancelled' and o.payment_status not in ('cancelled','refunded')
      and (o.expires_at is null or o.expires_at>now() or a.customer_expires_at>now())) then
    return '{"code":"ACTIVE_SEATS"}';
  end if;
  select max(greatest(o.expires_at,a.customer_expires_at))+interval '48 hours' into deadline
    from public.account_assignments a join public.orders o on o.id=a.order_id
    where a.email_account_id=p_account_id and (p_order_id is null or a.order_id=p_order_id) and a.reassigned_at is null and a.status<>'revoked'
      and o.payment_status='paid' and o.status::text<>'cancelled'
      and (a.released_at is null or a.released_at>=o.expires_at or a.status='expired');
  if deadline>now() then return jsonb_build_object('code','RENEWAL_HOLD','until',deadline); end if;
  update public.account_assignments a set released_at=coalesce(a.released_at,now()),
    reassigned_at=now(),status=case when a.status='revoked' then 'revoked' else 'expired' end
    from public.orders o where a.email_account_id=p_account_id and a.order_id=o.id and (p_order_id is null or a.order_id=p_order_id)
      and a.reassigned_at is null and (o.expires_at<=now() or o.status::text='cancelled' or o.payment_status in ('refunded','cancelled'));
  get diagnostics released=row_count;
  if released=0 then return '{"code":"EMPTY"}'; end if;
  delete from public.otp_sessions where account_id=p_account_id and (p_order_id is null or order_id=p_order_id);
  update public.service_reauth_sessions set closed_at=now() where email_account_id=p_account_id and closed_at is null and (p_order_id is null or order_id=p_order_id);
  update public.email_accounts set needs_rotation=exists(select from public.account_assignments
    where email_account_id=p_account_id and reassigned_at is null and status='expired') where id=p_account_id;
  insert into public.audit_logs(store_id,actor_type,actor_id,action,entity_type,entity_id,metadata)
    values(account.store_id,'admin',p_admin,'crunchyroll_seats_reset','email_account',account.id,
      jsonb_build_object('order_id',p_order_id,'cleared',released,'sessions_removed',true));
  return jsonb_build_object('code','OK','cleared',released);
exception when lock_not_available then return '{"code":"BUSY"}';
end $$;
revoke all on function public.reset_crunchyroll_seats(uuid,text,boolean,uuid) from public,anon,authenticated;
grant execute on function public.reset_crunchyroll_seats(uuid,text,boolean,uuid) to service_role;

create or replace function public.rotate_crunchyroll_master_credentials(
  p_account_id uuid,p_password jsonb,p_pins jsonb,p_admin text
) returns jsonb language plpgsql security definer set search_path=public as $$
declare v_account public.email_accounts%rowtype; v_profiles jsonb; v_pin jsonb; v_slot integer; v_changed integer:=0;
begin
  select * into v_account from public.email_accounts where id=p_account_id for update;
  if not found or v_account.service_type::text<>'crunchyroll' or v_account.credential_scope<>'crunchyroll_native'
    or p_password is null then return jsonb_build_object('code','INVALID_ACCOUNT'); end if;
  v_profiles:=v_account.crunchyroll_profiles;
  if p_pins is not null then
    if jsonb_typeof(p_pins)<>'array' or jsonb_array_length(p_pins)<>4 then
      return jsonb_build_object('code','INVALID_PINS'); end if;
    for v_slot in 1..4 loop
      if exists(select 1 from public.account_assignments a join public.orders o on o.id=a.order_id
        where a.email_account_id=p_account_id and a.profile_number=v_slot and a.status='expired'
          and not exists(select 1 from public.account_assignments active join public.orders current_order on current_order.id=active.order_id
            where active.email_account_id=p_account_id and active.profile_number=v_slot
              and active.released_at is null
              and public.order_holds_inventory_seat(current_order))) then
        v_pin:=p_pins->(v_slot-1);
        if v_pin is null or jsonb_typeof(v_pin)<>'object' then return jsonb_build_object('code','INVALID_PINS'); end if;
        v_profiles:=jsonb_set(v_profiles,array[(v_slot-1)::text],jsonb_build_object('name',v_slot::text,'pin',v_pin));
        v_changed:=v_changed+1;
      end if;
    end loop;
  end if;
  update public.email_accounts set encrypted_connection=coalesce(encrypted_connection,'{}'::jsonb)
      ||jsonb_build_object('password',p_password),crunchyroll_profiles=v_profiles,
      password_updated_at=now(),last_rotated_at=now(),needs_rotation=false
    where id=p_account_id;
  insert into public.audit_logs(store_id,actor_type,actor_id,action,entity_type,entity_id,metadata)
    values(v_account.store_id,'admin',left(p_admin,200),'master_credentials_rotated','email_account',p_account_id,
      jsonb_build_object('expired_pins_rotated',v_changed));
  return jsonb_build_object('code','OK','expiredPinsRotated',v_changed);
end $$;
revoke all on function public.rotate_crunchyroll_master_credentials(uuid,jsonb,jsonb,text) from public,anon,authenticated;
grant execute on function public.rotate_crunchyroll_master_credentials(uuid,jsonb,jsonb,text) to service_role;

commit;
