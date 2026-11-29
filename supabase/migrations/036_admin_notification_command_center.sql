-- Internal admin notification command center. No external messaging dependency.
alter table public.email_accounts
  add column if not exists credential_scope text not null default 'managed_external';
do $$ begin
  if not exists (select 1 from pg_constraint where conname='email_accounts_credential_scope_check') then
    alter table public.email_accounts add constraint email_accounts_credential_scope_check
      check (credential_scope in ('crunchyroll_native','google_identity','service_account','managed_external'));
  end if;
end $$;

alter table public.admin_notifications
  add column if not exists category text not null default 'system',
  add column if not exists action_tab text,
  add column if not exists action_ref_id text,
  add column if not exists is_read boolean not null default false;

do $$ begin
  if not exists (select 1 from pg_constraint where conname='admin_notifications_category_check') then
    alter table public.admin_notifications add constraint admin_notifications_category_check
      check (category in ('security','warranty','inventory','system'));
  end if;
end $$;

update public.admin_notifications set
  category=case
    when source ilike '%security%' then 'security'
    when source ilike '%inventory%' or source ilike '%stock%' then 'inventory'
    when source ilike '%compensation%' or source ilike '%warranty%' then 'warranty'
    else 'system' end,
  action_tab=case
    when source ilike '%security%' then 'security'
    when source ilike '%inventory%' or source ilike '%stock%' then 'accounts'
    when source ilike '%compensation%' or source ilike '%warranty%' then 'compensations'
    else coalesce(action_tab,'overview') end,
  action_ref_id=coalesce(action_ref_id,entity_id::text),
  is_read=(read_at is not null);

create or replace function public.normalize_admin_notification()
returns trigger language plpgsql set search_path=public as $$
begin
  if new.category is null or new.category='system' then
    new.category:=case
      when new.source ilike '%security%' then 'security'
      when new.source ilike '%inventory%' or new.source ilike '%stock%' then 'inventory'
      when new.source ilike '%compensation%' or new.source ilike '%warranty%' then 'warranty'
      else 'system' end;
  end if;
  new.action_tab:=coalesce(new.action_tab,case new.category when 'security' then 'security' when 'warranty' then 'compensations' when 'inventory' then 'accounts' else 'overview' end);
  new.action_ref_id:=coalesce(new.action_ref_id,new.entity_id::text);
  if tg_op='UPDATE' and new.is_read is distinct from old.is_read then
    new.read_at:=case when new.is_read then coalesce(new.read_at,now()) else null end;
  else
    new.is_read:=new.read_at is not null;
  end if;
  return new;
end $$;

drop trigger if exists normalize_admin_notification on public.admin_notifications;
create trigger normalize_admin_notification before insert or update on public.admin_notifications
for each row execute function public.normalize_admin_notification();

create index if not exists admin_notifications_command_center_idx
  on public.admin_notifications(is_read,category,created_at desc);

create or replace function public.notify_when_shared_account_full()
returns trigger language plpgsql security definer set search_path=public as $$
declare v_account public.email_accounts%rowtype; v_used integer;
begin
  select * into v_account from public.email_accounts where id=new.email_account_id;
  if v_account.account_mode<>'shared' then return new; end if;
  select count(*) into v_used from public.account_assignments where email_account_id=new.email_account_id and released_at is null;
  if v_used>=v_account.max_slots then
    insert into public.admin_notifications(dedupe_key,category,severity,title,message,source,entity_type,entity_id,action_tab,action_ref_id)
    values('shared-full:'||v_account.id::text||':'||v_used::text,'inventory','warning','اكتمل حساب مشترك 4/4',v_account.mailbox_alias||' — لا توجد مقاعد شاغرة حاليًا.','inventory-capacity','email_account',v_account.id,'accounts',v_account.id::text)
    on conflict(dedupe_key) do update set is_read=false,read_at=null,updated_at=now();
  end if;
  return new;
end $$;
drop trigger if exists notify_when_shared_account_full on public.account_assignments;
create trigger notify_when_shared_account_full after insert on public.account_assignments
for each row execute function public.notify_when_shared_account_full();
