begin;

-- Reapply the atomic lock fix even where the earlier lookup migration already ran.
create or replace function public.verify_order_phone_last4(p_order_id uuid, p_last4 text)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare
  v_phone text;
  v_number text;
  v_attempts integer;
begin
  select regexp_replace(translate(coalesce(customer_phone,''),'٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹','01234567890123456789'),'[^0-9]','','g'),order_number
    into v_phone,v_number from public.orders where id=p_order_id;
  if not found or length(v_phone)<4 then return jsonb_build_object('status','unavailable'); end if;
  insert into public.order_phone_verification_locks(order_id) values(p_order_id) on conflict do nothing;
  select failed_attempts into v_attempts from public.order_phone_verification_locks where order_id=p_order_id for update;
  if v_attempts>=3 then return jsonb_build_object('status','locked','attempts_remaining',0); end if;
  if p_last4 ~ '^[0-9]{4}$' and right(v_phone,4)=p_last4 then
    update public.order_phone_verification_locks set failed_attempts=0,updated_at=clock_timestamp() where order_id=p_order_id;
    return jsonb_build_object('status','verified');
  end if;
  update public.order_phone_verification_locks
    set failed_attempts=failed_attempts+1,
        locked_until=case when failed_attempts+1>=3 then 'infinity'::timestamptz else null end,
        updated_at=clock_timestamp()
    where order_id=p_order_id and failed_attempts<3
    returning failed_attempts into v_attempts;
  if v_attempts is null then return jsonb_build_object('status','locked','attempts_remaining',0); end if;
  if v_attempts>=3 then
    insert into public.audit_logs(actor_type,action,entity_type,entity_id,metadata)
      values('customer','phone_last4_permanent_lock','order',p_order_id,jsonb_build_object('attempts',3));
    insert into public.admin_notifications(dedupe_key,category,severity,title,message,source,entity_type,entity_id,action_tab,action_ref_id,is_read,updated_at)
      values('phone-last4-permanent:'||p_order_id,'security','critical','قفل تحقق دائم','قفل التحقق للطلب #'||ltrim(v_number,'#')||' بعد 3 محاولات خاطئة.','phone-verification-security','order',p_order_id,'security',p_order_id::text,false,clock_timestamp())
      on conflict(dedupe_key) do nothing;
    return jsonb_build_object('status','locked','attempts_remaining',0);
  end if;
  return jsonb_build_object('status','invalid','attempts_remaining',3-v_attempts);
end $$;
revoke all on function public.verify_order_phone_last4(uuid,text) from public,anon,authenticated;
grant execute on function public.verify_order_phone_last4(uuid,text) to service_role;

commit;
