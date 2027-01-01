begin;
set local lock_timeout='3s';

-- A poll revision describes order intake, independent of outbound delivery.
alter table public.salla_poll_orders
  add column if not exists failure_count integer not null default 0,
  add column if not exists last_failure text;

create or replace function public.queue_salla_poll(p_merchant text,p_lease uuid,p_rows jsonb,p_next integer)
returns setof public.salla_poll_orders language plpgsql set search_path=pg_catalog,public,pg_temp as $$
declare v_start timestamptz;
begin
  update public.salla_poll_state set next_page=p_next
    where merchant=p_merchant and lease=p_lease and locked_until>now()
    returning started_at into strict v_start;
  insert into public.salla_poll_orders as q(merchant,order_id,revision,created_at)
    select p_merchant,r.id,r.revision,r.created_at
    from jsonb_to_recordset(p_rows) as r(id text,revision text,created_at timestamptz)
    where r.created_at >= v_start - interval '168 hours' and r.created_at <= now()
    on conflict(merchant,order_id) do update set revision=excluded.revision,retry_at=now(),
      failure_count=0,last_failure=null
    where q.revision is distinct from excluded.revision;
  return query
    select q.* from public.salla_poll_orders q
    where q.merchant=p_merchant and q.retry_at<=now()
    order by (q.failure_count=0) desc,case when q.failure_count=0 then q.created_at end desc,
      q.retry_at,q.created_at limit 6;
end $$;

-- Retire the legacy outbound claim even for deployments predating manual links.
revoke all on function public.claim_salla_portal_item(uuid,text) from public,anon,authenticated,service_role;

-- Only a worker holding the current merchant lease can finish a due revision.
-- Never requeue a successful read because a portal link was entered manually.
create or replace function public.finish_salla_poll(p_merchant text,p_lease uuid,p_order_id text,
  p_revision text,p_failure text)
returns boolean language plpgsql security invoker set search_path=pg_catalog,public,pg_temp as $$
declare
  attempts integer;
  delays integer[]:=array[2,10,30,120,360];
begin
  if p_failure is not null and p_failure not in ('order','items','address') then
    raise exception 'Unknown reconciliation failure';
  end if;
  perform 1 from public.salla_poll_state where merchant=p_merchant and lease=p_lease
    and locked_until>now() for update;
  if not found then return false; end if;
  update public.salla_poll_orders q set
    failure_count=case when p_failure is null then 0 else q.failure_count+1 end,
    last_failure=p_failure,
    retry_at=case when p_failure is not null and q.failure_count<cardinality(delays)
      then now()+make_interval(mins=>delays[q.failure_count+1]) else null end
    where merchant=p_merchant and order_id=p_order_id and revision=p_revision and retry_at<=now()
    returning failure_count into attempts;
  if not found then return false; end if;
  if attempts>cardinality(delays) then
    insert into public.admin_notifications(dedupe_key,category,severity,title,message,source,action_tab)
      values('salla-intake:'||p_merchant||':'||p_order_id,'orders','warning',
        'تعذّرت مزامنة طلب سلة','توقفت إعادة المحاولة للطلب '||p_order_id||
        ' بعد ست محاولات. راجع الطلب في سلة. سيُفحص مجددًا عند تحديثه.',
        'salla_poll','dossiers')
      on conflict(dedupe_key) do update set is_read=false,read_at=null,updated_at=now(),message=excluded.message;
  end if;
  return true;
end $$;
revoke all on function public.finish_salla_poll(text,uuid,text,text,text) from public,anon,authenticated;
grant execute on function public.finish_salla_poll(text,uuid,text,text,text) to service_role;
notify pgrst,'reload schema';
commit;
