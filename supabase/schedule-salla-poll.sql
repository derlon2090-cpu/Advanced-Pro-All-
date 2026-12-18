-- Run once in Supabase after applying the migration and deploying the cron handler.
begin;
create extension if not exists pg_cron;
create extension if not exists pg_net;
create or replace function public.dispatch_salla_poll()
returns void language plpgsql set search_path=pg_catalog,pg_temp as $$
declare
  ticket uuid := gen_random_uuid();
  request bigint;
begin
  if not exists(select 1 from public.salla_oauth_credentials where singleton and encrypted_tokens is not null)
    or exists(select 1 from public.salla_poll_state where locked_until>now()) then return; end if;
  select net.http_post(
    url:='https://advpro.app/api/cron/salla-reconcile',
    headers:=jsonb_build_object('X-Salla-Poll-Ticket',ticket,'Content-Type','application/json'),
    body:='{}'::jsonb, timeout_milliseconds:=50000) into request;
  insert into public.salla_poll_dispatch(ticket_hash,expires_at,request_id)
    values(sha256(uuid_send(ticket)),now()+interval '29 seconds',request)
    on conflict(singleton) do update set ticket_hash=excluded.ticket_hash,
      expires_at=excluded.expires_at,request_id=excluded.request_id,accepted_at=null;
end $$;
revoke all on function public.dispatch_salla_poll() from public,anon,authenticated,service_role;
select cron.schedule('advpro-salla-poll','30 seconds','select public.dispatch_salla_poll()');
commit;
