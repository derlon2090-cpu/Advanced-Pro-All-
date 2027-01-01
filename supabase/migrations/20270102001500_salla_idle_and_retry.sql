begin;
set local lock_timeout='2s';

-- Supabase checks the union of the two schedules. Only the selected cadence
-- issues an HTTP ticket. Historical imports must not sustain active mode.
create or replace function public.salla_backup_due(stamp timestamptz)
returns boolean language sql stable security invoker set search_path=pg_catalog,public,pg_temp as $$
  select mod(extract(minute from stamp at time zone 'UTC')::int,
    case when exists(select from public.salla_poll_orders where retry_at<=stamp)
      or exists(select from public.processed_webhook_events where provider='salla'
        and event_type like 'order.%' and processed_at>stamp-interval '15 minutes' and processed_at<=stamp
        and event_id not like 'reconcile:%' and event_id not like 'history:%')
      or exists(select from public.salla_poll_orders where failure_count=0
        and created_at>stamp-interval '15 minutes' and created_at<=stamp)
      then 2 else 15 end)=0
$$;
revoke all on function public.salla_backup_due(timestamptz) from public,anon,authenticated,service_role;
create index if not exists salla_poll_recent_order on public.salla_poll_orders(created_at) where failure_count=0;

do $migration$
declare job record;
begin
  if to_regclass('cron.job') is null then return; end if;
  select jobid,command,schedule into strict job from cron.job where jobname='advpro-salla-poll';
  if trim(job.command)<>'select public.dispatch_salla_poll() where public.salla_backup_due(now())' then
    raise exception 'Unexpected Salla dispatcher';
  end if;
  if job.schedule<>'*/2,*/15 * * * *' then
    perform cron.alter_job(job.jobid,schedule=>'*/2,*/15 * * * *');
  end if;
end $migration$;

-- Only one recovery attempt for an explicit transient error. A different
-- order revision resets the budget in queue_salla_poll. Closed rows stay closed.
create or replace function public.finish_salla_poll(p_merchant text,p_lease uuid,p_order_id text,
  p_revision text,p_failure text)
returns boolean language plpgsql security invoker set search_path=pg_catalog,public,pg_temp as $$
declare
  retry_time timestamptz;
  reason text:=regexp_replace(p_failure,'^transient_','');
begin
  if p_failure is not null and p_failure !~ '^(transient_)?(order|items|address)$' then
    raise exception 'Unknown reconciliation failure';
  end if;
  perform 1 from public.salla_poll_state where merchant=p_merchant and lease=p_lease
    and locked_until>now() for update;
  if not found then return false; end if;
  update public.salla_poll_orders q set
    failure_count=case when p_failure is null then 0 else q.failure_count+1 end,
    last_failure=reason,
    retry_at=case when p_failure like 'transient%' and q.failure_count=0
      then now()+interval '2 minutes' else null end
    where merchant=p_merchant and order_id=p_order_id and revision=p_revision and retry_at<=now()
    returning retry_at into retry_time;
  if not found then return false; end if;
  if reason is not null and retry_time is null then
    insert into public.admin_notifications(dedupe_key,category,severity,title,message,source,action_tab)
      values('salla-intake:'||p_merchant||':'||p_order_id,'orders','warning',
        'تحتاج مزامنة طلب سلة إلى مراجعة','توقفت المحاولات التلقائية للطلب '||p_order_id||
        ' بسبب تعذّر قراءة '||case reason when 'items' then 'المنتجات' when 'address' then 'العنوان' else 'بيانات الطلب' end||
        '. راجع الطلب في سلة. ستُستأنف المزامنة عند تغيّر بياناته.',
        'salla_poll','dossiers')
      on conflict(dedupe_key) do update set is_read=false,read_at=null,updated_at=now(),
        title=excluded.title,message=excluded.message;
  end if;
  return true;
end $$;
revoke all on function public.finish_salla_poll(text,uuid,text,text,text) from public,anon,authenticated;
grant execute on function public.finish_salla_poll(text,uuid,text,text,text) to service_role;
commit;
