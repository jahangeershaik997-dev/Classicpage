-- Rollback for 20261218000100_restaurant_schema.sql (restaurant TEST project only).
-- DESTRUCTIVE: removes all restaurant sandbox bills, payments, refunds and logs.
-- Export what you need first (CRM "Export CSV", or pg_dump --schema=restaurant).
-- Run rollback/20261218000200_restaurant_functions.down.sql first.
begin;
do $$ begin
  if to_regclass('public.orders') is not null or to_regclass('public.draws') is not null then
    raise exception 'Refusing to run: this looks like the production Classic Page project.';
  end if;
end $$;
drop schema restaurant cascade;
commit;
