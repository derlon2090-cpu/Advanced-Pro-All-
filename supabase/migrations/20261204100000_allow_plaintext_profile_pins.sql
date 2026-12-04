begin;

-- PINs belong to Crunchyroll profiles and may be stored as four-digit strings.
-- Remove the encrypted-only rule if an earlier deployment installed it.
alter table public.email_accounts
  drop constraint if exists email_accounts_crunchyroll_pins_encrypted;

commit;
