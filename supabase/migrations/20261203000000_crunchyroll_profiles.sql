-- Four persistent Crunchyroll profiles per account. An assignment keeps its
-- profile number for its lifetime, even when other orders are released.
alter table public.email_accounts
  add column if not exists crunchyroll_profiles jsonb not null default '[{"name":"1","pin":"1723"},{"name":"2","pin":"4321"},{"name":"3","pin":"9827"},{"name":"4","pin":"3957"}]'::jsonb;

alter table public.account_assignments
  add column if not exists profile_number smallint;

alter table public.account_assignments
  drop constraint if exists account_assignments_profile_number_check;
alter table public.account_assignments
  add constraint account_assignments_profile_number_check
  check (profile_number between 1 and 4);

-- Backfill active seats in their original allocation order.
with numbered as (
  select aa.id, row_number() over (
    partition by aa.email_account_id order by aa.assigned_at, aa.id
  ) as slot
  from public.account_assignments aa
  join public.email_accounts ea on ea.id = aa.email_account_id
  join public.orders o on o.id = aa.order_id
  where ea.service_type = 'crunchyroll' and aa.released_at is null
    and o.status::text not in ('expired','cancelled')
    and (o.expires_at is null or o.expires_at > now())
)
update public.account_assignments aa set profile_number = numbered.slot
from numbered where aa.id = numbered.id and numbered.slot between 1 and 4
  and aa.profile_number is null;

create or replace function public.assign_crunchyroll_profile()
returns trigger language plpgsql set search_path = public as $$
declare
  v_service text;
  v_number smallint;
begin
  if new.released_at is not null then return new; end if;
  -- The account lock serializes competing seat claims.
  select service_type::text into v_service from public.email_accounts
    where id = new.email_account_id for update;
  if v_service is distinct from 'crunchyroll' then
    new.profile_number := null;
    return new;
  end if;
  if tg_op = 'UPDATE' then
    if old.email_account_id = new.email_account_id
      and old.released_at is null and old.profile_number between 1 and 4
      and not exists (
        select 1 from public.account_assignments aa
        join public.orders o on o.id = aa.order_id
        where aa.email_account_id = new.email_account_id and aa.released_at is null
          and aa.id <> new.id and aa.profile_number = old.profile_number
          and o.status::text not in ('expired','cancelled')
          and (o.expires_at is null or o.expires_at > now())
      ) then
      return new;
    end if;
  end if;
  select n into v_number from generate_series(1,4) n
  where not exists (
    select 1 from public.account_assignments aa
    join public.orders o on o.id = aa.order_id
    where aa.email_account_id = new.email_account_id and aa.released_at is null
      and aa.id is distinct from new.id and aa.profile_number = n
      and o.status::text not in ('expired','cancelled')
      and (o.expires_at is null or o.expires_at > now())
  ) order by n limit 1;
  if v_number is null then raise exception 'No Crunchyroll profile available for account %', new.email_account_id; end if;
  new.profile_number := v_number;
  return new;
end $$;

drop trigger if exists assign_crunchyroll_profile_trigger on public.account_assignments;
create trigger assign_crunchyroll_profile_trigger
before insert or update of email_account_id, released_at on public.account_assignments
for each row execute function public.assign_crunchyroll_profile();
