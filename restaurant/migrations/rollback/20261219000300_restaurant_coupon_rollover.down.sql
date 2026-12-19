alter table restaurant.settings drop column coupon_series_size;
-- re-apply 20261218000900_restaurant_offers.sql _issue_coupons() to restore single-series numbering
