-- WhatsApp updates (broadcast) to everyone with active customer WhatsApp consent, sent through AiSensy.
begin;
create table restaurant.broadcasts (
  id bigint generated always as identity primary key,
  message text not null check (char_length(message) between 5 and 600),
  created_by uuid not null references restaurant.staff(user_id),
  created_at timestamptz not null default now(),
  total integer not null default 0
);
create table restaurant.broadcast_sends (
  id bigint generated always as identity primary key,
  broadcast_id bigint not null references restaurant.broadcasts(id),
  recipient text not null check (recipient ~ '^91[6-9][0-9]{9}$'),
  status text not null default 'queued' check (status in ('queued','sending','sent','failed','skipped')),
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  lease_until timestamptz,
  last_error text check (char_length(last_error) <= 200),
  provider_message_id text,
  updated_at timestamptz not null default now(),
  unique (broadcast_id, recipient)
);
create index broadcast_sends_due_idx on restaurant.broadcast_sends(next_attempt_at) where status in ('queued','failed','sending');
alter table restaurant.broadcasts enable row level security;
alter table restaurant.broadcast_sends enable row level security;
revoke all on restaurant.broadcasts, restaurant.broadcast_sends from public;

create function public.rt_admin_broadcasts(p_actor uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform restaurant._owner(p_actor);
  return jsonb_build_object(
    'audience', (select count(distinct k.recipient) from restaurant.consents k where k.channel = 'whatsapp' and k.role = 'customer'
                  and k.revoked_at is null and k.recipient ~ '^91[6-9][0-9]{9}$'),
    'sent_today', (select count(*) from restaurant.broadcasts b where (b.created_at at time zone 'Asia/Kolkata')::date = (now() at time zone 'Asia/Kolkata')::date),
    'items', coalesce((select jsonb_agg(jsonb_build_object('id', b.id, 'message', b.message, 'created_at', b.created_at, 'total', b.total,
        'sent', (select count(*) from restaurant.broadcast_sends s where s.broadcast_id = b.id and s.status = 'sent'),
        'failed', (select count(*) from restaurant.broadcast_sends s where s.broadcast_id = b.id and (s.status = 'skipped' or (s.status = 'failed' and s.attempts >= 3))),
        'pending', (select count(*) from restaurant.broadcast_sends s where s.broadcast_id = b.id and (s.status in ('queued','sending') or (s.status = 'failed' and s.attempts < 3)))) order by b.id desc)
      from (select * from restaurant.broadcasts order by id desc limit 20) b), '[]'::jsonb));
end $$;

-- At most 3 updates per India day, so a double tap or mistake cannot flood customers.
create function public.rt_admin_send_broadcast(p_actor uuid, p_message text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m text := trim(p_message); bid bigint; n integer;
begin
  perform restaurant._owner(p_actor);
  if m is null or char_length(m) not between 5 and 600 then raise exception using message = 'validation_failed'; end if;
  perform pg_advisory_xact_lock(hashtext('restaurant.broadcast'));
  if (select count(*) from restaurant.broadcasts b where (b.created_at at time zone 'Asia/Kolkata')::date = (now() at time zone 'Asia/Kolkata')::date) >= 3 then
    raise exception using message = 'broadcast_limit';
  end if;
  insert into restaurant.broadcasts(message, created_by) values (m, p_actor) returning id into bid;
  insert into restaurant.broadcast_sends(broadcast_id, recipient)
    select distinct bid, k.recipient from restaurant.consents k where k.channel = 'whatsapp' and k.role = 'customer'
      and k.revoked_at is null and k.recipient ~ '^91[6-9][0-9]{9}$';
  get diagnostics n = row_count;
  update restaurant.broadcasts set total = n where id = bid;
  return jsonb_build_object('id', bid, 'total', n);
end $$;

create function public.rt_claim_broadcast(p_limit integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r jsonb;
begin
  with due as (
    select s.id from restaurant.broadcast_sends s
    where (s.status in ('queued','failed') and s.attempts < 3 and s.next_attempt_at <= now()) or (s.status = 'sending' and s.lease_until < now())
    order by s.id limit least(p_limit, 50) for update skip locked
  ), claimed as (
    update restaurant.broadcast_sends s set status = 'sending', attempts = s.attempts + 1, lease_until = now() + interval '2 minutes', updated_at = now()
    from due where s.id = due.id returning s.*
  )
  select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'recipient', c.recipient, 'message', b.message,
      'consented', exists (select 1 from restaurant.consents k where k.channel = 'whatsapp' and k.recipient = c.recipient and k.revoked_at is null),
      'name', (select x.customer_name from restaurant.bills x where '91' || x.customer_phone = c.recipient and x.customer_name is not null order by x.created_at desc limit 1))), '[]'::jsonb) into r
  from claimed c join restaurant.broadcasts b on b.id = c.broadcast_id;
  return r;
end $$;

create function public.rt_finish_broadcast(p_id bigint, p_status text, p_error text, p_provider_id text) returns void
language sql security definer set search_path = '' as $$
  update restaurant.broadcast_sends set status = case when p_status in ('sent','failed','skipped') then p_status else 'failed' end,
    last_error = left(p_error, 200), provider_message_id = left(p_provider_id, 200), lease_until = null,
    next_attempt_at = now() + make_interval(mins => 5 * attempts), updated_at = now()
  where id = p_id
$$;
do $$ declare f record; begin
  for f in select p.oid::regprocedure sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where (n.nspname = 'public' and p.proname like 'rt\_%') or n.nspname = 'restaurant' loop
    execute format('revoke all on function %s from public', f.sig);
    if exists (select 1 from pg_roles where rolname = 'anon') then execute format('revoke all on function %s from anon, authenticated', f.sig); end if;
    if exists (select 1 from pg_roles where rolname = 'service_role') and f.sig::text like 'rt\_%' then
      execute format('grant execute on function %s to service_role', f.sig);
    end if;
  end loop;
end $$;
commit;
