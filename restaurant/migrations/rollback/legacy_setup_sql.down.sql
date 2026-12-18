-- Only for a TEST project where the superseded restaurant/setup.sql (commits 8d14acd..9f8427a) was run.
-- Removes the legacy public.restaurant_test_* objects before installing the versioned migrations.
-- DESTRUCTIVE for legacy sandbox bills: export them first if needed.
begin;
do $$ begin
  if to_regclass('public.orders') is not null or to_regclass('public.draws') is not null then
    raise exception 'Refusing to run: this looks like the production Classic Page project.';
  end if;
end $$;
drop function if exists public.issue_restaurant_test_bill(jsonb);
drop table if exists public.restaurant_test_bills;
drop table if exists public.restaurant_test_menu;
commit;
