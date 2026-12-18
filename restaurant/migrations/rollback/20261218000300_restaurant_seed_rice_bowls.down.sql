-- Rollback for the rice bowl seed (TEST project only). Deactivates rather than deletes, because
-- issued bills reference menu items; historical bills keep their price snapshots.
begin;
update restaurant.menu_items set active = false where sku in ('chicken-rice-bowl','paneer-rice-bowl','veg-rice-bowl');
update restaurant.discounts set active = false where name = '10% off on 3 or more bowls';
commit;
