begin;
alter table public.salla_product_mappings
  add column auth_mode text not null default 'password' check(auth_mode in ('password','otp'));
update public.salla_product_mappings set auth_mode='otp' where service_type='crunchyroll';

-- PostgREST computed field. Mixed orders inherit the strictest matching product.
create function public.product_auth_mode(o public.orders) returns text
language sql stable security invoker set search_path=public,pg_temp as $$
  select case when o.service_type='crunchyroll' or exists (
    select 1 from public.salla_product_mappings m where m.auth_mode='otp'
      and m.service_type=o.service_type and (
        m.product_title=o.product_name or exists (
          select from jsonb_array_elements(case when jsonb_typeof(o.loyalty_items)='array'
            then o.loyalty_items else '[]'::jsonb end) x
          where x->>'product_id'=m.salla_product_id
        )
      )
  ) then 'otp' else 'password' end
$$;
revoke all on function public.product_auth_mode(public.orders) from public,anon,authenticated;
grant execute on function public.product_auth_mode(public.orders) to service_role;
notify pgrst,'reload schema';
commit;
