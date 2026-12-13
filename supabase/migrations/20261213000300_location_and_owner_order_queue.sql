-- Optional, consent-based purchase location and owner-only order review queue.
alter table public.orders
  add column if not exists purchase_latitude double precision,
  add column if not exists purchase_longitude double precision,
  add column if not exists purchase_accuracy_m double precision,
  add column if not exists location_captured_at timestamptz;

do $constraints$
begin
  if not exists (select 1 from pg_constraint where conname = 'orders_purchase_latitude_range' and conrelid = 'public.orders'::regclass) then
    alter table public.orders add constraint orders_purchase_latitude_range
      check (purchase_latitude is null or purchase_latitude between -90 and 90);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'orders_purchase_longitude_range' and conrelid = 'public.orders'::regclass) then
    alter table public.orders add constraint orders_purchase_longitude_range
      check (purchase_longitude is null or purchase_longitude between -180 and 180);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'orders_purchase_accuracy_nonnegative' and conrelid = 'public.orders'::regclass) then
    alter table public.orders add constraint orders_purchase_accuracy_nonnegative
      check (purchase_accuracy_m is null or purchase_accuracy_m between 0 and 100000);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'orders_purchase_location_pair_check' and conrelid = 'public.orders'::regclass) then
    alter table public.orders add constraint orders_purchase_location_pair_check
      check ((purchase_latitude is null and purchase_longitude is null) or
             (purchase_latitude is not null and purchase_longitude is not null));
  end if;
end $constraints$;

create index if not exists orders_status_created_idx
  on public.orders(order_status, created_at desc);

create or replace function public.cp_owner_order_queue_v1(
  p_actor_id uuid,
  p_draw_number integer default null,
  p_status text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_draw_id uuid;
  v_result jsonb;
begin
  if not exists (select 1 from public.user_roles where user_id = p_actor_id and role = 'owner') then
    raise exception using message = 'owner_access_required';
  end if;

  if p_status is not null and p_status not in (
    'awaiting_payment', 'payment_claimed', 'confirmed', 'expired', 'cancelled', 'refunded'
  ) then
    raise exception using message = 'invalid_status';
  end if;

  if p_draw_number is not null then
    select id into v_draw_id from public.draws where draw_number = p_draw_number;
    if v_draw_id is null then
      raise exception using message = 'draw_not_found';
    end if;
  end if;

  select coalesce(jsonb_agg(row_data order by created_at desc), '[]'::jsonb)
  into v_result
  from (
    select o.created_at,
      jsonb_build_object(
        'order_id', o.id,
        'order_code', o.order_code,
        'order_number', o.order_number,
        'order_status', o.order_status,
        'payment_status', o.payment_status,
        'quantity', o.quantity,
        'amount_paise', o.amount_paise,
        'payment_route', o.payment_route,
        'payment_upi_id', o.payment_upi_id,
        'payment_reference', o.payment_reference,
        'provider_reference', o.payment_provider_reference,
        'reservation_expires_at', o.reservation_expires_at,
        'created_at', o.created_at,
        'draw_number', d.draw_number,
        'draw_title', d.title,
        'buyer_name', c.full_name,
        'buyer_mobile', c.mobile,
        'buyer_email', c.email,
        'agent_code', a.agent_code,
        'coupon_codes', coalesce((
          select jsonb_agg(cp.coupon_letter::text || lpad(cp.coupon_number::text, greatest(3,length(cp.coupon_number::text)), '0') order by cp.coupon_letter, cp.coupon_number)
          from public.coupons cp where cp.order_id = o.id
        ), '[]'::jsonb),
        'held_coupon_codes', coalesce((
          select jsonb_agg(h.series_letter::text || lpad(h.coupon_number::text, greatest(3,length(h.coupon_number::text)), '0') order by h.series_letter, h.coupon_number)
          from public.order_coupon_holds h where h.order_id = o.id
        ), '[]'::jsonb),
        'purchase_location', case when o.purchase_latitude is null then null else jsonb_build_object(
          'latitude', o.purchase_latitude,
          'longitude', o.purchase_longitude,
          'accuracy_m', o.purchase_accuracy_m,
          'captured_at', o.location_captured_at
        ) end
      ) as row_data
    from public.orders o
    join public.draws d on d.id = o.draw_id
    join public.customers c on c.id = o.customer_id
    left join public.agents a on a.id = o.agent_id
    where (v_draw_id is null or o.draw_id = v_draw_id)
      and (p_status is null or o.order_status = p_status)
    order by o.created_at desc
    limit 500
  ) rows_for_owner;

  return v_result;
end;
$$;

revoke all on function public.cp_owner_order_queue_v1(uuid, integer, text) from public, anon, authenticated;
grant execute on function public.cp_owner_order_queue_v1(uuid, integer, text) to service_role;

-- Use the Worker for private order reads, never expose GPS through client grants.
revoke select on public.orders from anon, authenticated;
grant select(id,order_code,customer_id,agent_id,draw_id,quantity,amount_paise,created_at,order_status,payment_status) on public.orders to authenticated;

-- Keep four-digit coupons intact in both confirmation responses.
do $fix$
declare src text;
begin
 src := pg_get_functiondef('public.finalize_verified_order_v1(uuid,text,integer)'::regprocedure);
 execute replace(src,'lpad(c.coupon_number::text, 3,','lpad(c.coupon_number::text, greatest(3,length(c.coupon_number::text)),');
end $fix$;
