begin;
-- A local clock check issues the existing signed ticket only when due.
-- Incoming order webhooks bypass this backup entirely.
create or replace function public.salla_backup_due(stamp timestamptz)
returns boolean language sql stable security invoker set search_path=pg_catalog,public,pg_temp as $$
  select mod(extract(minute from stamp at time zone 'UTC')::int,
    case when exists(select from public.salla_poll_orders where retry_at<=stamp)
      or exists(select from public.processed_webhook_events where provider='salla'
        and event_type like 'order.%' and processed_at between stamp-interval '15 minutes' and stamp
        and event_id not like 'reconcile:%' and event_id not like 'history:%')
      then 2 else 5 end)=0
$$;
revoke all on function public.salla_backup_due(timestamptz) from public,anon,authenticated,service_role;
do $migration$
declare job record;
  new_command text:='select public.dispatch_salla_poll() where public.salla_backup_due(now())';
begin
 if to_regclass('cron.job') is null then return; end if;
 for job in select jobid,command,schedule from cron.job where jobname='advpro-salla-poll' loop
   if job.schedule='*/2 * * * *' and trim(job.command) in ('select public.dispatch_salla_poll()','select public.dispatch_salla_poll();') then
     perform cron.alter_job(job.jobid,schedule=>'*/2,*/5 * * * *',command=>new_command);
   elsif job.command<>new_command then raise exception 'Unexpected Salla dispatcher'; end if;
 end loop;
end $migration$;
commit;
