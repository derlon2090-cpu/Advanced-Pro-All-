alter table public.orders add column if not exists phone_country text;
alter table public.orders add column if not exists bound_country text;
alter table public.orders add column if not exists locked_device_meta jsonb not null default '{}'::jsonb;
alter table public.orders add column if not exists geo_review_required boolean not null default false;
alter table public.orders add column if not exists geo_review_score integer;
alter table public.orders add column if not exists geo_review_country text;
alter table public.orders add column if not exists geo_review_started_at timestamptz;
alter table public.orders add column if not exists geo_review_resolved_at timestamptz;

alter table public.orders add constraint orders_phone_country_iso2 check (phone_country is null or phone_country ~ '^[A-Z]{2}$');
alter table public.orders add constraint orders_bound_country_iso2 check (bound_country is null or bound_country ~ '^[A-Z]{2}$');
alter table public.orders add constraint orders_geo_review_score_range check (geo_review_score is null or geo_review_score between 0 and 100);

update public.orders set bound_country = registered_country_code
where bound_country is null and registered_country_code ~ '^[A-Z]{2}$';

with prefixes(prefix,country) as (values
  ('966','SA'),('965','KW'),('971','AE'),('974','QA'),('973','BH'),('968','OM'),
  ('20','EG'),('962','JO'),('964','IQ'),('961','LB'),('212','MA'),('216','TN'),
  ('213','DZ'),('967','YE'),('249','SD'),('970','PS'),('972','IL'),('218','LY'),
  ('963','SY'),('252','SO'),('222','MR'),('253','DJ'),('90','TR'),('44','GB'),
  ('49','DE'),('31','NL'),('33','FR'),('1','US'),('61','AU'),('64','NZ'),
  ('91','IN'),('92','PK'),('880','BD'),('62','ID'),('60','MY'),('65','SG'),
  ('81','JP'),('82','KR'),('86','CN'),('27','ZA'),('234','NG'),('254','KE'),
  ('55','BR'),('52','MX'),('34','ES'),('39','IT'),('41','CH'),('43','AT'),
  ('46','SE'),('47','NO'),('45','DK'),('358','FI'),('353','IE'),('351','PT'),
  ('48','PL'),('380','UA'),('7','RU'),('66','TH'),('63','PH'),('84','VN'),
  ('56','CL'),('54','AR')
), normalized as (
  select id,case when digits like '00%' then substring(digits from 3) else digits end as digits
  from (select id,regexp_replace(coalesce(customer_phone,''),'[^0-9]','','g') as digits
        from public.orders where phone_country is null) source
), matched as (
  select distinct on (n.id) n.id,p.country
  from normalized n join prefixes p on n.digits like p.prefix || '%'
  order by n.id,length(p.prefix) desc
)
update public.orders o set phone_country=coalesce(m.country,case when n.digits ~ '^05[0-9]{8}$' then 'SA' end)
from normalized n left join matched m on m.id=n.id
where o.id=n.id and o.phone_country is null;
