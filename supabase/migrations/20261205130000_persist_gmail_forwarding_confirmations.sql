begin;

create table if not exists public.gmail_forwarding_confirmations (
  email text primary key check (email = lower(btrim(email)) and email ~ '^[^[:space:]@]+@(gmail|googlemail)\.com$'),
  confirmed_at timestamptz not null default now(),
  confirmed_by text
);

alter table public.gmail_forwarding_confirmations enable row level security;
revoke all on public.gmail_forwarding_confirmations from public, anon, authenticated;
grant select, insert, update on public.gmail_forwarding_confirmations to service_role;

insert into public.gmail_forwarding_confirmations(email, confirmed_at)
select lower(btrim(coalesce(nullif(source_gmail,''),target_account_email))), min(coalesce(confirmed_at,received_at))
from public.inbound_verification_messages
where message_type='forwarding_confirmation' and (auto_confirm_status='confirmed' or confirmed_at is not null)
  and lower(btrim(coalesce(nullif(source_gmail,''),target_account_email))) ~ '^[^[:space:]@]+@(gmail|googlemail)\.com$'
group by 1 on conflict(email) do nothing;

create or replace function public.remember_gmail_forwarding_confirmation()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare address text;
begin
  address := lower(btrim(coalesce(nullif(new.source_gmail,''),new.target_account_email)));
  if address ~ '^[^[:space:]@]+@(gmail|googlemail)\.com$' then
    insert into public.gmail_forwarding_confirmations(email,confirmed_at)
    values(address,coalesce(new.confirmed_at,new.received_at))
    on conflict(email) do nothing;
  end if;
  return new;
end $$;
revoke all on function public.remember_gmail_forwarding_confirmation() from public, anon, authenticated;

drop trigger if exists remember_gmail_forwarding_confirmation on public.inbound_verification_messages;
create trigger remember_gmail_forwarding_confirmation
after insert or update of auto_confirm_status, confirmed_at, source_gmail on public.inbound_verification_messages
for each row when (new.message_type='forwarding_confirmation'
  and (new.auto_confirm_status='confirmed' or new.confirmed_at is not null))
execute function public.remember_gmail_forwarding_confirmation();

commit;
