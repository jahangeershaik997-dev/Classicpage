-- Existing restaurant sandbox only. Retain original bill totals and tax labels.
begin;
alter table public.restaurant_test_bills
 add column tax_included boolean not null default false;
do $
declare old_check name;
begin
 select conname into strict old_check from pg_constraint
 where conrelid='public.restaurant_test_bills'::regclass and contype='c'
 and pg_get_constraintdef(oid) like '%amount_paise%' and pg_get_constraintdef(oid) like '%subtotal%';
 execute format('alter table public.restaurant_test_bills drop constraint %I',old_check);
end $;
alter table public.restaurant_test_bills alter column tax_included set default true,
 add constraint restaurant_bill_total check(amount_paise = subtotal - discount + (case when tax_included then 0 else tax end) and amount_paise > 0);
delete from public.restaurant_test_menu where sku in ('tea','dosa','idli');
insert into public.restaurant_test_menu values
 ('chicken','Chicken Rice Bowl',45000),('paneer','Paneer Rice Bowl',45000),('veg','Veg Rice Bowl',45000);


-- Staff issue a bill from SQL Editor. Only trusted menu data supplies prices.
create or replace function public.issue_restaurant_test_bill(cart jsonb) returns uuid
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
