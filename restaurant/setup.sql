-- Run once in a dedicated TEST Supabase project. No references to CRM or sales tables.
begin;
create table public.restaurant_test_menu (
 sku text primary key, name text not null, price integer not null check(price between 1 and 1000000)
);
insert into public.restaurant_test_menu values
 ('chicken','Chicken Rice Bowl',45000),('paneer','Paneer Rice Bowl',45000),('veg','Veg Rice Bowl',45000);

create table public.restaurant_test_bills (
 id uuid primary key default gen_random_uuid(),
 token_hash text not null unique,
 bill_no bigint generated always as identity unique,
 items jsonb not null, subtotal integer not null, discount integer not null, tax integer not null,
 tax_included boolean not null default true,
 amount_paise integer not null check(amount_paise = subtotal - discount + (case when tax_included then 0 else tax end) and amount_paise > 0),
 currency text not null default 'INR' check(currency='INR'),
 state text not null default 'open' check(state in ('open','creating','pending','paid')),
 provider_order text unique, payment_id text unique, paid_at timestamptz,
 delivery text not null default 'waiting', delivery_report jsonb,
 created_at timestamptz default now(),
 check ((state in ('pending','paid')) = (provider_order is not null)),
 check ((state='paid') = (payment_id is not null) and (state='paid') = (paid_at is not null))
);
alter table public.restaurant_test_menu enable row level security;
alter table public.restaurant_test_bills enable row level security;
revoke all on public.restaurant_test_menu, public.restaurant_test_bills from public, anon, authenticated, service_role;
grant select on public.restaurant_test_menu, public.restaurant_test_bills to service_role;
grant update(state,provider_order,payment_id,paid_at,delivery,delivery_report) on public.restaurant_test_bills to service_role;

-- Staff issue a bill from SQL Editor. Only trusted menu data supplies prices.
create function public.issue_restaurant_test_bill(cart jsonb) returns uuid
language plpgsql security definer set search_path = '' as $$
declare lines jsonb; total integer; bowls integer; rebate integer; taxes integer; token uuid := gen_random_uuid();
begin
 if cart is null or jsonb_typeof(cart) <> 'object' or cart='{}'::jsonb then raise exception 'Invalid cart'; end if;
 if exists(select 1 from jsonb_each_text(cart) c left join public.restaurant_test_menu m on m.sku=c.key
   where m.sku is null or c.value is null or c.value !~ '^[1-9][0-9]?$') then raise exception 'Invalid item or quantity'; end if;
 select jsonb_agg(jsonb_build_object('name',m.name,'unit',m.price,'qty',c.value::integer) order by m.sku),
 sum(m.price*c.value::integer) , sum(c.value::integer) into lines,total,bowls from jsonb_each_text(cart) c join public.restaurant_test_menu m on m.sku=c.key;
 -- Illustrative test rules only. Round each component to whole paise.
 rebate := case when bowls > 3 then round(total*0.10) else 0 end;
 taxes := round((total-rebate)*5.0/105);
 insert into public.restaurant_test_bills(token_hash,items,subtotal,discount,tax,amount_paise)
 values(encode(sha256(convert_to(token::text,'UTF8')),'hex'),lines,total,rebate,taxes,total-rebate);
 return token;
end $$;
revoke all on function public.issue_restaurant_test_bill(jsonb) from public,anon,authenticated,service_role;
commit;
