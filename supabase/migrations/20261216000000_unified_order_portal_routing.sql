-- Keep recognition of every paid order separate from delivery of portal links.
alter table public.salla_product_mappings
  add column if not exists portal_type text not null default 'none',
  add column if not exists portal_url text,
  add column if not exists tier_type text not null default 'shared_profile';
alter table public.salla_product_mappings
  add constraint salla_product_mappings_portal_type_check
  check (portal_type in ('main','crunchyroll','none'));
alter table public.salla_product_mappings
  add constraint salla_product_mappings_tier_type_check
  check (tier_type in ('shared_profile','private_account'));
update public.salla_product_mappings
set portal_type = case when service_type::text = 'crunchyroll' or
      coalesce(product_title,'') ~* 'crunchyroll|كرانشي' or salla_product_id ~* 'crunchyroll|كرانشي'
      then 'crunchyroll' else 'main' end,
    portal_url = case when service_type::text = 'crunchyroll' or
      coalesce(product_title,'') ~* 'crunchyroll|كرانشي' or salla_product_id ~* 'crunchyroll|كرانشي'
      then 'https://anime.advpro.app' else 'https://advpro.app' end;

alter table public.orders
  add column if not exists portal_type text not null default 'none',
  add column if not exists portal_url text,
  add column if not exists portal_link_dispatched boolean not null default false,
  add column if not exists tier_type text;
alter table public.orders
  add constraint orders_portal_type_check check (portal_type in ('main','crunchyroll','none'));
alter table public.orders
  add constraint orders_tier_type_check check (tier_type is null or tier_type in ('shared_profile','private_account'));
update public.orders
set portal_type = case when service_type::text = 'crunchyroll' or coalesce(product_name,'') ~* 'crunchyroll|كرانشي'
      then 'crunchyroll' else 'main' end,
    portal_url = case when service_type::text = 'crunchyroll' or coalesce(product_name,'') ~* 'crunchyroll|كرانشي'
      then 'https://anime.advpro.app' else 'https://advpro.app' end;

create table public.salla_order_portal_items (
  order_id uuid not null references public.orders(id) on delete cascade,
  item_key text not null,
  salla_order_item_id text,
  salla_product_id text,
  portal_type text not null default 'none' check (portal_type in ('main','crunchyroll','none')),
  portal_url text,
  portal_link_dispatched boolean not null default false,
  dispatch_claimed_at timestamptz,
  primary key (order_id, item_key),
  check ((portal_type = 'none' and portal_url is null) or
    (portal_type = 'main' and portal_url = 'https://advpro.app') or
    (portal_type = 'crunchyroll' and portal_url = 'https://anime.advpro.app'))
);
alter table public.salla_order_portal_items enable row level security;
revoke all on public.salla_order_portal_items from public, anon, authenticated;
grant select, insert, update on public.salla_order_portal_items to service_role;

create function public.claim_salla_portal_item(p_order_id uuid, p_item_key text)
returns boolean language plpgsql security definer set search_path=public as $$
declare v_claimed boolean;
begin
  update public.salla_order_portal_items
  set dispatch_claimed_at = now()
  where order_id = p_order_id and item_key = p_item_key
    and portal_type <> 'none' and portal_link_dispatched = false
    and dispatch_claimed_at is null
  returning true into v_claimed;
  return coalesce(v_claimed, false);
end $$;
revoke all on function public.claim_salla_portal_item(uuid,text) from public, anon, authenticated;
grant execute on function public.claim_salla_portal_item(uuid,text) to service_role;
