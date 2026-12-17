-- Safe to apply after the existing lookup migration; preserves older deployments.
create index if not exists orders_reference_id_lookup_idx
  on public.orders using btree (reference_id) where reference_id is not null;
create index if not exists orders_salla_order_id_lookup_idx
  on public.orders using btree (salla_order_id);
