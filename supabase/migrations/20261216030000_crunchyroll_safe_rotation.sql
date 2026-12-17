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
              and active.status='active' and active.released_at is null
              and active.customer_expires_at>now() and public.order_holds_inventory_seat(current_order))) then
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
