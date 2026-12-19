-- Item names may be a single character (e.g. "1"); still at most 80.
begin;
alter table restaurant.menu_items drop constraint menu_items_name_check;
alter table restaurant.menu_items add constraint menu_items_name_check check (char_length(name) between 1 and 80);
commit;
