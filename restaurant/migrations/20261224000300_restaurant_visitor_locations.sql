-- Approximate location (city / state / country from Cloudflare's IP lookup) for online orders, and a daily
-- count of unique visitors per city. No IP addresses are stored: a visitor is recognised for one day only by
-- a one-way hash that cannot be reversed, and those hashes are deleted after two days.
alter table restaurant.bills
  add column if not exists geo_city text check (char_length(geo_city) <= 80),
  add column if not exists geo_region text check (char_length(geo_region) <= 80),
  add column if not exists geo_country text check (char_length(geo_country) <= 2);

create table if not exists restaurant.visits (
  day date not null,
  city text not null default '',
  region text not null default '',
  country text not null default '',
  visitors integer not null default 0,
  primary key (day, city, region, country)
);
create table if not exists restaurant.visit_seen (day date not null, h text not null, primary key (day, h));
alter table restaurant.visits enable row level security;
alter table restaurant.visit_seen enable row level security;

create or replace function public.rt_track_visit(p jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare d date := (now() at time zone 'Asia/Kolkata')::date; n integer;
begin
  if coalesce(p->>'h', '') !~ '^[0-9a-f]{64}$' then return; end if;
  insert into restaurant.visit_seen(day, h) values (d, p->>'h') on conflict do nothing;
  get diagnostics n = row_count;
  if n = 0 then return; end if;  -- already counted today
  insert into restaurant.visits(day, city, region, country, visitors)
    values (d, left(coalesce(p->>'city', ''), 80), left(coalesce(p->>'region', ''), 80), left(coalesce(p->>'country', ''), 2), 1)
    on conflict (day, city, region, country) do update set visitors = restaurant.visits.visitors + 1;
  delete from restaurant.visit_seen where day < d - 1;
end $$;

-- Location of the person who placed an online order; set once, right after the order is created.
create or replace function public.rt_set_bill_geo(p_token_hash text, p jsonb) returns void
language sql security definer set search_path = '' as $$
  update restaurant.bills set geo_city = nullif(left(p->>'city', 80), ''), geo_region = nullif(left(p->>'region', 80), ''),
      geo_country = nullif(left(p->>'country', 2), '')
    where token_hash = p_token_hash and geo_country is null and source = 'online' and created_at > now() - interval '10 minutes';
$$;

-- CSV feeds for the Google Sheet (IMPORTDATA). Visitors: per day and city. Orders: paid online bills only.
create or replace function public.rt_geo_report(p_kind text) returns jsonb
language sql security definer set search_path = '' as $$
  select case p_kind
    when 'visitors' then coalesce((select jsonb_agg(jsonb_build_array(to_char(v.day, 'YYYY-MM-DD'), v.city, v.region, v.country, v.visitors,
        (select count(*) from restaurant.bills b where b.state = 'paid' and b.source = 'online'
          and (b.paid_at at time zone 'Asia/Kolkata')::date = v.day and coalesce(b.geo_city, '') = v.city
          and coalesce(b.geo_region, '') = v.region and coalesce(b.geo_country, '') = v.country))
        order by v.day desc, v.visitors desc) from restaurant.visits v), '[]'::jsonb)
    when 'orders' then coalesce((select jsonb_agg(jsonb_build_array('CP-' || b.bill_no, coalesce(b.geo_city, ''), coalesce(b.geo_region, ''),
        coalesce(b.geo_country, '')) order by b.bill_no desc)
      from restaurant.bills b where b.state = 'paid' and b.geo_country is not null), '[]'::jsonb)
  end;
$$;

revoke all on function public.rt_track_visit(jsonb), public.rt_set_bill_geo(text, jsonb), public.rt_geo_report(text) from public, anon, authenticated;
grant execute on function public.rt_track_visit(jsonb), public.rt_set_bill_geo(text, jsonb), public.rt_geo_report(text) to service_role;
