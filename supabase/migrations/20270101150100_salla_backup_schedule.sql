begin;
-- Leave webhook processing and the existing signed dispatcher unchanged.
do $migration$
declare job record;
begin
  if to_regclass('cron.job') is null then return; end if;
  for job in select jobid,schedule from cron.job where jobname='advpro-salla-poll' loop
    if job.schedule='30 seconds' then
      perform cron.alter_job(job.jobid,schedule=>'*/2 * * * *');
    elsif job.schedule<>'*/2 * * * *' then
      raise exception 'Unexpected schedule for advpro-salla-poll';
    end if;
  end loop;
end $migration$;
commit;
