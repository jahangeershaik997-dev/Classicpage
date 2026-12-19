drop function if exists public.rt_failure_alerts_due();
alter table restaurant.settings drop column alerts_checked_at;
