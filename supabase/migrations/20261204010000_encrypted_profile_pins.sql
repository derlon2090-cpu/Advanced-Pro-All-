begin;

alter table public.email_accounts
  add constraint email_accounts_crunchyroll_pins_encrypted
  check (service_type::text <> 'crunchyroll' or (
    jsonb_typeof(crunchyroll_profiles) = 'array'
    and jsonb_array_length(crunchyroll_profiles) = 4
    and not jsonb_path_exists(crunchyroll_profiles, '$[*] ? (@.pin.type() != "object")')
  )) not valid;

commit;
