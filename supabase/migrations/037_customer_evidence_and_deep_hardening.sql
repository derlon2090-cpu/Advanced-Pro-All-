-- Permanent customer evidence dossiers, webhook idempotency and operational hardening.

create table if not exists public.customer_evidence_logs (
  id bigint generated always as identity primary key,
  order_id uuid,
  order_number text not null,
  customer_name text,
  customer_phone text,
  customer_email text,
  portal text not null default 'home' check (portal in ('home','anime','gpt','warranty')),
  event_type text not null,
  event_title_ar text not null,
  event_details_ar text,
  device_info jsonb not null default '{}'::jsonb,
  ip_address text,
  country text,
  is_violation boolean not null default false,
  source_ref text,
  created_at timestamptz not null default now()
);
create index if not exists customer_evidence_order_time_idx on public.customer_evidence_logs(order_id, created_at desc);
create index if not exists customer_evidence_number_time_idx on public.customer_evidence_logs(order_number, created_at desc);
create index if not exists customer_evidence_violation_idx on public.customer_evidence_logs(is_violation, created_at desc);
create index if not exists customer_evidence_customer_idx on public.customer_evidence_logs(customer_phone, customer_email);
alter table public.customer_evidence_logs enable row level security;
revoke all on public.customer_evidence_logs from public, anon, authenticated;
grant select, insert on public.customer_evidence_logs to service_role;
grant usage, select on sequence public.customer_evidence_logs_id_seq to service_role;

create or replace function public.customer_evidence_immutable()
returns trigger language plpgsql set search_path=public as $$
begin
  raise exception 'customer evidence is append-only';
end $$;
drop trigger if exists customer_evidence_immutable on public.customer_evidence_logs;
create trigger customer_evidence_immutable before update or delete on public.customer_evidence_logs
for each row execute function public.customer_evidence_immutable();

create or replace function public.record_customer_evidence(
  p_order_id uuid, p_event_type text, p_title text, p_details text default null,
  p_device_info jsonb default '{}'::jsonb, p_ip text default null,
  p_country text default null, p_is_violation boolean default false,
  p_source_ref text default null, p_created_at timestamptz default now()
) returns bigint language plpgsql security definer set search_path=public as $$
declare v_order public.orders%rowtype; v_name text; v_id bigint; v_portal text;
begin
  select * into v_order from public.orders where id=p_order_id;
  if not found then return null; end if;
  select c.name into v_name from public.customers c where c.id=v_order.customer_id;
  v_portal := case
    when lower(coalesce(v_order.service_type,'')) like '%chatgpt%' then 'gpt'
    when lower(coalesce(v_order.service_type,'')) like '%crunch%' then 'anime'
    else 'home' end;
  insert into public.customer_evidence_logs(
    order_id,order_number,customer_name,customer_phone,customer_email,portal,event_type,
    event_title_ar,event_details_ar,device_info,ip_address,country,is_violation,source_ref,created_at
  ) values (
    v_order.id,v_order.order_number,coalesce(nullif(v_name,''),'عميل أدفانسد برو'),v_order.customer_phone,
    v_order.customer_email,v_portal,left(p_event_type,80),left(p_title,240),left(p_details,2000),
    coalesce(p_device_info,'{}'::jsonb),left(p_ip,128),left(p_country,100),coalesce(p_is_violation,false),
    left(p_source_ref,200),coalesce(p_created_at,now())
  ) returning id into v_id;
  return v_id;
end $$;
revoke all on function public.record_customer_evidence(uuid,text,text,text,jsonb,text,text,boolean,text,timestamptz) from public;
grant execute on function public.record_customer_evidence(uuid,text,text,text,jsonb,text,text,boolean,text,timestamptz) to service_role;

create or replace function public.capture_device_evidence()
returns trigger language plpgsql security definer set search_path=public as $$
declare v_type text; v_title text; v_violation boolean;
begin
  v_violation := new.decision like 'blocked_%';
  v_type := case when new.decision like '%reset%' then 'DEVICE_RESET_USED'
    when v_violation then 'DEVICE_MISMATCH_BLOCKED' else 'DEVICE_BOUND' end;
  v_title := case when v_type='DEVICE_RESET_USED' then 'استخدام فرصة نقل الجهاز'
    when v_violation then 'محاولة دخول من جهاز أو متصفح غير موثّق'
    else 'توثيق أو استخدام الجهاز المعتمد' end;
  perform public.record_customer_evidence(new.order_id,v_type,v_title,
    'قرار نظام حماية الجهاز: '||new.decision,
    jsonb_build_object('device_name',new.device_name,'physical_hash',new.physical_core_hash,
      'browser_hash',new.browser_dna_hash,'confidence',new.confidence,'city',new.city_name),
    null,new.country_code,v_violation,'device_access_events:'||new.id,new.occurred_at);
  return new;
end $$;
drop trigger if exists capture_device_evidence on public.device_access_events;
create trigger capture_device_evidence after insert on public.device_access_events
for each row execute function public.capture_device_evidence();

create or replace function public.capture_portal_activity_evidence()
returns trigger language plpgsql security definer set search_path=public as $$
begin
  perform public.record_customer_evidence(new.order_id,
    case when new.activity_type='terms_consent' then 'CONSENT_SEALED' else 'CREDENTIALS_VIEWED' end,
    case when new.activity_type='terms_consent' then 'إقرار وموافقة العميل على شروط الاستخدام' else 'فتح بيانات الاشتراك من الجهاز الموثّق' end,
    'نشاط موثّق داخل بوابة العميل: '||new.activity_type,
    jsonb_build_object('physical_hash',new.physical_core_hash),null,null,false,
    'portal_activity_events:'||new.id,new.occurred_at);
  return new;
end $$;
drop trigger if exists capture_portal_activity_evidence on public.portal_activity_events;
create trigger capture_portal_activity_evidence after insert on public.portal_activity_events
for each row execute function public.capture_portal_activity_evidence();

create or replace function public.capture_order_evidence()
returns trigger language plpgsql security definer set search_path=public as $$
begin
  if old.acknowledged_at is null and new.acknowledged_at is not null then
    perform public.record_customer_evidence(new.id,'CONSENT_SEALED','إقرار وموافقة العميل على شروط الاستخدام',
      'وافق العميل قبل كشف بيانات الاشتراك على الالتزام بالجهاز الموثّق والتطبيق الرسمي.',
      jsonb_build_object('device_name',new.locked_device_name),new.acknowledged_ip,new.registered_country_code,false,'orders:acknowledged_at',new.acknowledged_at);
  end if;
  if old.status is distinct from new.status and new.status::text='delivered' then
    perform public.record_customer_evidence(new.id,'ACTIVATED','تفعيل وتسليم الاشتراك',
      'تم تخصيص الحساب وتفعيل الطلب بنجاح.',jsonb_build_object(),null,null,false,'orders:delivered',new.updated_at);
  end if;
  if old.payment_status is distinct from new.payment_status and new.payment_status in ('cancelled','refunded') then
    perform public.record_customer_evidence(new.id,'ORDER_REVOKED','إلغاء صلاحية الطلب من بوابة الدفع',
      'أُلغي الوصول وحُرر المقعد تلقائيًا بسبب حالة الدفع: '||new.payment_status,
      jsonb_build_object(),null,null,false,'orders:payment_status',new.updated_at);
  end if;
  return new;
end $$;
drop trigger if exists capture_order_evidence on public.orders;
create trigger capture_order_evidence after update on public.orders
for each row execute function public.capture_order_evidence();

create or replace function public.capture_audit_evidence()
returns trigger language plpgsql security definer set search_path=public as $$
declare v_type text; v_title text; v_violation boolean;
begin
  if new.entity_type<>'order' or new.entity_id is null then return new; end if;
  v_type := case
    when new.action like '%browser%block%' then 'BROWSER_LOGIN_BLOCKED'
    when new.action like '%2fa%' or new.action like '%totp%' then '2FA_REQUESTED'
    when new.action like '%cooldown%' or new.action like '%strike%' or new.action='confirmed_device_abuse' then 'STRIKE_COOLDOWN'
    when new.action like '%reset%' then 'DEVICE_RESET_USED' else null end;
  if v_type is null then return new; end if;
  v_violation := v_type in ('BROWSER_LOGIN_BLOCKED','STRIKE_COOLDOWN');
  v_title := case v_type when 'BROWSER_LOGIN_BLOCKED' then 'محاولة دخول من متصفح ويب محظور'
    when '2FA_REQUESTED' then 'طلب رمز تحقق ثنائي'
    when 'STRIKE_COOLDOWN' then 'تطبيق إجراء حماية أو تهدئة أمنية'
    else 'إعادة تعيين الجهاز' end;
  perform public.record_customer_evidence(new.entity_id,v_type,v_title,
    'حدث أمني موثّق: '||new.action,new.metadata,new.metadata->>'ip',new.metadata->>'country',v_violation,
    'audit_logs:'||new.id,new.created_at);
  return new;
end $$;
drop trigger if exists capture_audit_evidence on public.audit_logs;
create trigger capture_audit_evidence after insert on public.audit_logs
for each row execute function public.capture_audit_evidence();

create or replace function public.capture_compensation_evidence()
returns trigger language plpgsql security definer set search_path=public as $$
begin
  perform public.record_customer_evidence(new.order_id,'WARRANTY_TICKET_CREATED','فتح تذكرة ضمان أو تعويض',
    'سبب الطلب: '||new.reason||case when new.customer_note is null then '' else ' — '||new.customer_note end,
    jsonb_build_object('ticket_id',new.id,'evidence_image_url',new.evidence_image_url,
      'evidence_image_hash',new.evidence_image_hash,'status',new.status),null,null,false,
    'compensation_requests:'||new.id,new.created_at);
  return new;
end $$;
drop trigger if exists capture_compensation_evidence on public.compensation_requests;
create trigger capture_compensation_evidence after insert on public.compensation_requests
for each row execute function public.capture_compensation_evidence();

create or replace function public.notify_high_risk_dossier()
returns trigger language plpgsql security definer set search_path=public as $$
declare v_count integer;
begin
  if not new.is_violation then return new; end if;
  select count(*)::integer into v_count from public.customer_evidence_logs
    where order_id=new.order_id and is_violation;
  if v_count>=2 or new.event_type='STRIKE_COOLDOWN' then
    insert into public.admin_notifications(dedupe_key,category,severity,title,message,source,entity_type,entity_id,action_tab,action_ref_id,is_read,read_at,updated_at)
    values('dossier-risk:'||new.order_id,'security','critical','عميل مصنف: مخالف موثّق',
      'الطلب #'||new.order_number||' تجاوز حد المخالفات الموثقة. افتح ملف الأدلة للمراجعة.',
      'customer_evidence','order',new.order_id,'dossiers',new.order_id,false,null,now())
    on conflict(dedupe_key) do update set message=excluded.message,severity='critical',is_read=false,read_at=null,updated_at=now();
  end if;
  return new;
end $$;
drop trigger if exists notify_high_risk_dossier on public.customer_evidence_logs;
create trigger notify_high_risk_dossier after insert on public.customer_evidence_logs
for each row execute function public.notify_high_risk_dossier();

create table if not exists public.processed_webhook_events (
  provider text not null,
  event_id text not null,
  event_type text,
  payload_hash text,
  processed_at timestamptz not null default now(),
  primary key(provider,event_id)
);
alter table public.processed_webhook_events enable row level security;
revoke all on public.processed_webhook_events from public,anon,authenticated;
grant select,insert on public.processed_webhook_events to service_role;

alter table public.email_accounts
  add column if not exists imap_fail_count integer not null default 0,
  add column if not exists last_imap_error text,
  add column if not exists imap_circuit_opened_at timestamptz;

create or replace function public.revoke_salla_order(p_salla_order_id text,p_payment_status text)
returns table(order_id uuid,released boolean) language plpgsql security definer set search_path=public as $$
declare v_order_id uuid; v_released boolean:=false;
begin
  select id into v_order_id from public.orders where salla_order_id=p_salla_order_id for update;
  if v_order_id is null then return; end if;
  update public.account_assignments set released_at=now()
    where order_id=v_order_id and released_at is null;
  v_released:=found;
  update public.orders set payment_status=case when lower(p_payment_status)='refunded' then 'refunded' else 'cancelled' end,
    status='expired'::text::public.order_status,updated_at=now() where id=v_order_id;
  insert into public.audit_logs(actor_type,action,entity_type,entity_id,metadata)
    values('system','salla_order_revoked','order',v_order_id,jsonb_build_object('payment_status',p_payment_status,'released',v_released));
  return query select v_order_id,v_released;
end $$;
revoke all on function public.revoke_salla_order(text,text) from public;
grant execute on function public.revoke_salla_order(text,text) to service_role;

create or replace function public.reconcile_account_assignments()
returns table(released_slots integer,expired_orders integer) language plpgsql security definer set search_path=public as $$
declare v_released integer:=0; v_expired integer:=0;
begin
  with released as (
    update public.account_assignments aa set released_at=now()
    from public.orders o where aa.order_id=o.id and aa.released_at is null
      and (o.expires_at<now() or o.payment_status in ('cancelled','refunded') or o.status::text='expired')
    returning aa.order_id
  ) select count(*)::integer into v_released from released;
  with changed as (
    update public.orders set status='expired'::text::public.order_status,updated_at=now()
    where expires_at<now() and status::text<>'expired' returning id
  ) select count(*)::integer into v_expired from changed;
  return query select v_released,v_expired;
end $$;
revoke all on function public.reconcile_account_assignments() from public;
grant execute on function public.reconcile_account_assignments() to service_role;
