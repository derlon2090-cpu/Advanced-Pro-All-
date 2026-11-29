create or replace function public.capture_device_evidence()
returns trigger language plpgsql security definer set search_path=public as $$
declare v_type text; v_title text; v_violation boolean;
begin
  v_violation := new.decision like 'blocked_%';
  v_type := case when new.decision like '%reset%' then 'DEVICE_RESET_USED'
    when v_violation then 'DEVICE_MISMATCH_BLOCKED' else 'DEVICE_BOUND' end;
  v_title := case
    when new.decision = 'customer_device_reset' then 'استخدام فرصة نقل الجهاز الوحيدة 1/1'
    when v_type = 'DEVICE_RESET_USED' then 'استخدام فرصة نقل الجهاز'
    when v_violation then 'محاولة دخول من جهاز أو متصفح غير موثّق'
    else 'توثيق أو استخدام الجهاز المعتمد' end;
  perform public.record_customer_evidence(new.order_id,v_type,v_title,
    'قرار نظام حماية الجهاز: '||new.decision,
    jsonb_build_object('device_name',new.device_name,'physical_hash',new.physical_core_hash,
      'browser_hash',new.browser_dna_hash,'confidence',new.confidence,'city',new.city_name),
    host(new.ip_address),new.country_code,v_violation,'device_access_events:'||new.id,new.occurred_at);
  return new;
end $$;

-- Older deployments may already have the evidence table without the capture trigger.
create or replace trigger capture_device_evidence after insert on public.device_access_events
for each row execute function public.capture_device_evidence();
