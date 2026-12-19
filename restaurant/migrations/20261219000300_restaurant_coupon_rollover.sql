-- Optional (coupon_series_size set): coupons roll over in series of coupon_series_size (default 1000): A1..A1000, then B1..B1000, ...
-- until coupon_limit coupons in total (10000 = A..J). Starts at the single-letter coupon_prefix.
alter table restaurant.settings
  add column coupon_series_size integer check (coupon_series_size between 1 and 1000000);

create or replace function restaurant._issue_coupons() returns trigger language plpgsql security definer set search_path = '' as $$
declare s restaurant.settings; nbowls integer; d date := (now() at time zone 'Asia/Kolkata')::date; i integer;
  g integer; o bigint; base integer; sz integer; pfx text; num integer;
begin
  if new.state <> 'paid' or old.state = 'paid' then return new; end if;
  select * into s from restaurant.settings for update;  -- one numbering at a time
  if new.amount_paise < s.coupon_min_bill_paise then return new; end if;
  if exists (select 1 from restaurant.offers where active) then
    select id into o from restaurant.offers where active and d between starts_on and ends_on order by starts_on, id limit 1;
    if o is null then return new; end if;  -- no offer running today
  elsif (s.coupon_from is not null and d < s.coupon_from) or (s.coupon_to is not null and d > s.coupon_to) then return new; end if;
  select coalesce(sum(i2.qty), 0) into nbowls from restaurant.bill_items i2 where i2.bill_id = new.id;
  sz := s.coupon_series_size;
  if sz is not null and length(s.coupon_prefix) = 1 then
    base := ascii(s.coupon_prefix);
    -- coupons issued so far in this rolling scheme (A1 = 1, A1000 = 1000, B1 = 1001, ...)
    select coalesce(max((ascii(c.prefix) - base) * sz + c.n), 0) into g from restaurant.coupons c
      where length(c.prefix) = 1 and ascii(c.prefix) between base and 90 and c.n <= sz;
  else
    select coalesce(max(c.n), 0) into g from restaurant.coupons c where c.prefix = s.coupon_prefix;
  end if;
  for i in 1 .. nbowls loop
    exit when g >= s.coupon_limit;
    g := g + 1;
    if sz is not null and length(s.coupon_prefix) = 1 then
      exit when base + (g - 1) / sz > 90;  -- past Z
      pfx := chr(base + (g - 1) / sz); num := (g - 1) % sz + 1;
    else
      pfx := s.coupon_prefix; num := g;
    end if;
    insert into restaurant.coupons(code, prefix, n, bill_id, offer_id) values (pfx || num, pfx, num, new.id, o);
    if i = 1 then new.serial_no := pfx || num; end if;
  end loop;
  return new;
end $$;
