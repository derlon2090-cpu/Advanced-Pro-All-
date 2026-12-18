-- Run once in the production SQL Editor. Either both changes succeed or neither does.
begin;
set local lock_timeout = '5s';
do $$
declare
  src public.orders%rowtype;
  dst public.orders%rowtype;
  parent uuid;
  result jsonb;
begin
  select * into strict dst from public.orders where order_number='000'
    and service_type::text='crunchyroll' and payment_status='paid' and status::text='active'
    and expires_at>now() and requested_account_mode='shared' for update;
  select * into strict src from public.orders where order_number='22' and store_id=dst.store_id
    and service_type=dst.service_type and payment_status='paid' and status::text='delivered'
    and requested_account_mode='shared' for update;
  select email_account_id into strict parent from public.account_assignments
    where order_id=src.id and released_at is null and profile_number=4 for update;
  if exists(select from public.account_assignments where order_id=dst.id and released_at is null) then
    raise exception '000 already has a seat';
  end if;
  result:=public.admin_order_lifecycle_action('22','expire',src.id,'إنهاء الطلب التجريبي بطلب الإدارة');
  if result->>'code' is distinct from 'OK' then raise exception 'Could not release seat: %',result->>'code'; end if;
  result:=public.admin_order_lifecycle_action('000','reassign_account',dst.id,'تخصيص المقعد المحرر من الطلب التجريبي',null,null,parent);
  if result->>'code' is distinct from 'OK' then raise exception 'Could not assign seat: %',result->>'code'; end if;
end $$;
commit;
