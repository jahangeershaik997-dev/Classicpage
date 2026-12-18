-- Classic Page restaurant sandbox: menu and offer agreed by the owner (TEST project only).
--   Chicken Rice Bowl, Paneer Rice Bowl, Veg Rice Bowl: INR 450 each, tax-inclusive.
--   Automatic 10% off the whole bill for THREE OR MORE bowls (any combination).
-- Expected totals: 1=450, 2=900, 3=1215, 4=1620, 5=2025, 10=4050.
-- No tax rate is seeded: configure tax components in the CRM once the applicable rate is confirmed.
-- Idempotent: safe to run again.
begin;
update restaurant.settings set prices_include_tax = true;
insert into restaurant.categories(name, kind, sort) values ('Rice Bowls', 'food', 1) on conflict (name) do nothing;
insert into restaurant.menu_items(category_id, sku, name, price_paise)
  select c.id, v.sku, v.name, 45000 from restaurant.categories c,
    (values ('chicken-rice-bowl', 'Chicken Rice Bowl'), ('paneer-rice-bowl', 'Paneer Rice Bowl'), ('veg-rice-bowl', 'Veg Rice Bowl')) v(sku, name)
  where c.name = 'Rice Bowls'
  on conflict (sku) do update set name = excluded.name, price_paise = 45000, active = true;
insert into restaurant.discounts(name, kind, value, min_quantity, auto_apply)
  values ('10% off on 3 or more bowls', 'percent', 1000, 3, true)
  on conflict (name) do update set kind = 'percent', value = 1000, min_quantity = 3, auto_apply = true,
    min_subtotal_paise = 0, max_discount_paise = null, active = true;
commit;
