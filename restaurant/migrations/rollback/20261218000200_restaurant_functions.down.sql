-- Rollback for 20261218000200_restaurant_functions.sql (restaurant TEST project only).
-- Drops only the restaurant functions. Data tables are kept.
begin;
do $$ declare f record; begin
  for f in select p.oid::regprocedure sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where (n.nspname = 'public' and p.proname like 'rt\_%') or n.nspname = 'restaurant' loop
    execute format('drop function %s', f.sig);
  end loop;
end $$;
commit;
