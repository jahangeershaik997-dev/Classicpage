-- Owner and agent reporting helpers. Sensitive actions are callable only by the Worker service key.
-- The Worker must authenticate the caller and check user_roles before invoking these functions.

create or replace function public.cp_dashboard_summary_v1(
  p_actor_id uuid,
  p_draw_number integer default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_role text;
  v_agent_id uuid;
  v_draw_id uuid;
  v_summary jsonb;
  v_agents jsonb := '[]'::jsonb;
begin
  select role, agent_id into v_role, v_agent_id
  from public.user_roles where user_id = p_actor_id;

  if v_role is null or v_role not in ('owner', 'agent') then
    raise exception using message = 'dashboard_access_denied';
  end if;

  if p_draw_number is not null then
    select id into v_draw_id from public.draws where draw_number = p_draw_number;
    if v_draw_id is null then
      raise exception using message = 'draw_not_found';
    end if;
  end if;

  select jsonb_build_object(
    'orders', count(*),
    'pending_orders', count(*) filter (where o.order_status = 'awaiting_payment'),
    'confirmed_orders', count(*) filter (where o.order_status = 'confirmed' and o.payment_status = 'verified'),
    'confirmed_coupons', coalesce(sum(o.quantity) filter (where o.order_status = 'confirmed' and o.payment_status = 'verified'), 0),
    'confirmed_sales_paise', coalesce(sum(o.amount_paise) filter (where o.order_status = 'confirmed' and o.payment_status = 'verified'), 0)
  ) into v_summary
  from public.orders o
  where (v_role = 'owner' or o.agent_id = v_agent_id)
    and (v_draw_id is null or o.draw_id = v_draw_id);

  if v_role = 'owner' then
    select coalesce(jsonb_agg(jsonb_build_object(
      'agent_id', a.id,
      'display_name', a.display_name,
      'agent_code', a.agent_code,
      'active', a.active,
      'orders', coalesce(s.orders, 0),
      'confirmed_orders', coalesce(s.confirmed_orders, 0),
      'confirmed_sales_paise', coalesce(s.confirmed_sales_paise, 0)
    ) order by a.created_at), '[]'::jsonb)
    into v_agents
    from public.agents a
    left join lateral (
      select count(*) as orders,
        count(*) filter (where o.order_status = 'confirmed' and o.payment_status = 'verified') as confirmed_orders,
        coalesce(sum(o.amount_paise) filter (where o.order_status = 'confirmed' and o.payment_status = 'verified'), 0) as confirmed_sales_paise
      from public.orders o
      where o.agent_id = a.id and (v_draw_id is null or o.draw_id = v_draw_id)
    ) s on true;
  end if;

  return jsonb_build_object('role', v_role, 'summary', v_summary, 'agents', v_agents);
end;
$$;

revoke all on function public.cp_dashboard_summary_v1(uuid, integer) from public, anon, authenticated;
grant execute on function public.cp_dashboard_summary_v1(uuid, integer) to service_role;

create or replace function public.cp_create_agent_v1(
  p_actor_id uuid,
  p_auth_user_id uuid,
  p_display_name text,
  p_agent_code text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_agent public.agents%rowtype;
begin
  if not exists (select 1 from public.user_roles where user_id = p_actor_id and role = 'owner') then
    raise exception using message = 'owner_access_required';
  end if;
  if p_auth_user_id is null or length(trim(coalesce(p_display_name, ''))) not between 2 and 80
     or p_agent_code !~ '^[A-Z0-9_-]{4,16}$' then
    raise exception using message = 'invalid_agent';
  end if;

  insert into public.agents(auth_user_id, agent_code, display_name, active)
  values (p_auth_user_id, upper(trim(p_agent_code)), trim(p_display_name), true)
  returning * into v_agent;

  insert into public.user_roles(user_id, role, agent_id, customer_id)
  values (p_auth_user_id, 'agent', v_agent.id, null);

  return jsonb_build_object(
    'agent_id', v_agent.id,
    'agent_code', v_agent.agent_code,
    'display_name', v_agent.display_name,
    'active', v_agent.active
  );
end;
$$;

revoke all on function public.cp_create_agent_v1(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.cp_create_agent_v1(uuid, uuid, text, text) to service_role;

create or replace function public.cp_agent_order_list_v1(
  p_actor_id uuid,
  p_draw_number integer default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_role text;
  v_agent_id uuid;
  v_draw_id uuid;
  v_result jsonb;
begin
  select role, agent_id into v_role, v_agent_id
  from public.user_roles where user_id = p_actor_id;

  if v_role is null or v_role <> 'agent' or v_agent_id is null then
    raise exception using message = 'agent_access_required';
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
        'order_code', o.order_code,
        'order_number', o.order_number,
        'order_status', o.order_status,
        'payment_status', o.payment_status,
        'quantity', o.quantity,
        'amount_paise', o.amount_paise,
        'draw_number', d.draw_number,
        'draw_title', d.title,
        'created_at', o.created_at
      ) as row_data
    from public.orders o
    join public.draws d on d.id = o.draw_id
    where o.agent_id = v_agent_id
      and (v_draw_id is null or o.draw_id = v_draw_id)
    order by o.created_at desc
    limit 200
  ) agent_rows;

  return v_result;
end;
$$;

revoke all on function public.cp_agent_order_list_v1(uuid, integer) from public, anon, authenticated;
grant execute on function public.cp_agent_order_list_v1(uuid, integer) to service_role;
