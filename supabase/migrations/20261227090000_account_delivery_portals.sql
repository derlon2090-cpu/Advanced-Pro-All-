begin;
set local lock_timeout = '3s';

-- Allocation already requires a matching service and account mode. Keep each
-- inventory separate without reclassifying any existing products or accounts.
alter type public.service_category_enum add value if not exists 'vault';
alter type public.service_category_enum add value if not exists 'office';

alter table public.orders
  drop constraint orders_portal_type_check,
  add constraint orders_portal_type_check
    check (portal_type in ('main','crunchyroll','none','vault','office'));
alter table public.salla_product_mappings
  drop constraint salla_product_mappings_portal_type_check,
  add constraint salla_product_mappings_portal_type_check
    check (portal_type in ('main','crunchyroll','none','vault','office'));
alter table public.salla_order_portal_items
  drop constraint salla_order_portal_items_portal_type_check,
  drop constraint salla_order_portal_items_check,
  add constraint salla_order_portal_items_portal_type_check
    check (portal_type in ('main','crunchyroll','none','vault','office')),
  add constraint salla_order_portal_items_check check (
    (portal_type = 'none' and portal_url is null) or
    (portal_type = 'main' and portal_url = 'https://advpro.app') or
    (portal_type = 'crunchyroll' and portal_url = 'https://anime.advpro.app') or
    (portal_type = 'vault' and portal_url is not distinct from 'https://vault.advpro.app') or
    (portal_type = 'office' and portal_url is not distinct from 'https://office.advpro.app'));
alter table public.customer_evidence_logs
  drop constraint customer_evidence_logs_portal_check,
  add constraint customer_evidence_logs_portal_check
    check (portal in ('home','anime','gpt','warranty','loyalty','vault','office'));
commit;
