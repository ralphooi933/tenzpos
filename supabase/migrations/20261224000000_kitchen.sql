-- The kitchen: stations per outlet, category and item routing, kitchen tickets, and the kitchen display's device role.
--
-- A ticket holds only the lines of one round (or one counter sale) for one station. The tablet that sends the round makes and
-- prints the tickets and pushes them with the action; anything it did not ticket (an older tablet, a round inserted by another
-- route such as a QR order) is ticketed here when the transaction commits. A line is in at most one 'new' ticket and a void in
-- at most one 'void' ticket (unique indexes), so retries can never double anything. Kitchen problems never refuse a sale.

-- ---------------------------------------------------------------------------
-- The kitchen device role. A kitchen login is not a 'device': require_device(), app.device_shop_id() and so every sync_* and
-- row-level security refuse it without any further change.
-- ---------------------------------------------------------------------------
alter table app_users drop constraint app_users_role_check,
  add constraint app_users_role_check check (role in ('device', 'kitchen'));

create or replace function app.assign_device_outlet() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.role in ('device', 'kitchen') and new.device_id is not null
     and not exists (select 1 from device_outlet_assignments a where a.shop_id = new.shop_id and a.device_id = new.device_id) then
    insert into device_outlet_assignments (shop_id, device_id, outlet_id, from_at, acked_at)
    select new.shop_id, new.device_id, app.default_outlet(new.shop_id), 'epoch'::timestamptz, now()
    where app.default_outlet(new.shop_id) is not null;
  end if;
  return null;
end
$$;

select app.patch_function_text('public.bo_move_device(text,uuid)'::regprocedure,
  $f$u.role = 'device' and u.device_id = p_device_id$f$, $f$u.role in ('device', 'kitchen') and u.device_id = p_device_id$f$);
select app.patch_function_text('public.bo_set_outlet_active(uuid,boolean)'::regprocedure,
  $f$u.role = 'device' and u.revoked_at is null$f$, $f$u.role in ('device', 'kitchen') and u.revoked_at is null$f$);
select app.patch_function_text('public.revoke_device(text)'::regprocedure,
  $f$where role = 'device' and device_id = p_device_id$f$, $f$where role in ('device', 'kitchen') and device_id = p_device_id$f$);
select app.patch_function_text('public.bo_list_devices()'::regprocedure,
  $f$where a.role = 'device' and a.shop_id = v_shop$f$, $f$where a.role in ('device', 'kitchen') and a.shop_id = v_shop$f$);
select app.patch_function_text('public.bo_list_devices()'::regprocedure,
  $f$'userId', a.user_id,$f$, $f$'userId', a.user_id,
          'role', a.role,$f$);
-- A kitchen login is never turned into a counter tablet (or back): make a new login.
select app.patch_function_text('public.provision_device(uuid,text)'::regprocedure,
  $f$if exists (select 1 from app_users where shop_id = v_shop and device_id = p_device_id and user_id <> p_user_id) then$f$,
  $f$if existing.role = 'kitchen' then
    raise exception 'rejected: that login is a kitchen display';
  end if;
  if exists (select 1 from app_users where shop_id = v_shop and device_id = p_device_id and user_id <> p_user_id) then$f$);

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
create table kitchen_stations (
  shop_id uuid not null references shops (id),
  id text not null,
  outlet_id uuid not null,
  name text not null check (btrim(name) <> '' and char_length(name) <= 30),
  sort_order integer not null default 0,
  -- The counter tablet whose printer takes this station's tickets; null = shown on the display only.
  printer_device_id text null,
  amber_min integer not null default 10 check (amber_min between 1 and 600),
  red_min integer not null default 20 check (red_min between 1 and 600),
  active boolean not null default true,
  check (red_min >= amber_min),
  primary key (shop_id, id),
  foreign key (shop_id, outlet_id) references outlets (shop_id, id)
);
create index kitchen_stations_outlet_idx on kitchen_stations (shop_id, outlet_id);

create table kitchen_category_routes (
  shop_id uuid not null references shops (id),
  outlet_id uuid not null,
  category_id text not null,
  station_id text not null,
  primary key (shop_id, outlet_id, category_id),
  foreign key (shop_id, outlet_id) references outlets (shop_id, id),
  foreign key (shop_id, category_id) references categories (shop_id, id) on delete cascade,
  foreign key (shop_id, station_id) references kitchen_stations (shop_id, id)
);

-- An item's own route wins over its category's; a null station means it never goes to the kitchen.
create table kitchen_item_routes (
  shop_id uuid not null references shops (id),
  outlet_id uuid not null,
  item_id text not null,
  station_id text null,
  primary key (shop_id, outlet_id, item_id),
  foreign key (shop_id, outlet_id) references outlets (shop_id, id),
  foreign key (shop_id, item_id) references items (shop_id, id) on delete cascade,
  foreign key (shop_id, station_id) references kitchen_stations (shop_id, id)
);

create table kitchen_tickets (
  shop_id uuid not null references shops (id),
  id text not null,
  outlet_id uuid not null,
  station_id text not null,
  -- A table round (order_id) or a counter sale (sale_id).
  order_id text null,
  sale_id text null,
  kind text not null check (kind in ('new', 'void', 'moved')),
  number text not null check (char_length(number) between 1 and 20),
  order_type text not null default 'dine_in',
  table_name text null,
  from_table_name text null,
  queue_no text null,
  staff_id text not null default '',
  staff_name text not null default '',
  device_id text null,
  sent_at timestamptz not null,
  received_at timestamptz not null default now(),
  -- Null while a station's printer tablet still has to print it.
  printed_at timestamptz null,
  done_at timestamptz null,
  by_server boolean not null default false,
  txn bigint not null default txid_current(),
  primary key (shop_id, id),
  foreign key (shop_id, outlet_id) references outlets (shop_id, id),
  foreign key (shop_id, station_id) references kitchen_stations (shop_id, id),
  foreign key (shop_id, order_id) references open_orders (shop_id, id)
);
create index kitchen_tickets_open_idx on kitchen_tickets (shop_id, outlet_id, sent_at) where done_at is null;
create index kitchen_tickets_done_idx on kitchen_tickets (shop_id, outlet_id, done_at desc) where done_at is not null;
create index kitchen_tickets_order_idx on kitchen_tickets (shop_id, order_id);
create index kitchen_tickets_sale_idx on kitchen_tickets (shop_id, sale_id);
create index kitchen_tickets_unprinted_idx on kitchen_tickets (shop_id, station_id) where printed_at is null;
-- A server-made ticket's number counts the outlet's server-made tickets of the day.
create index kitchen_tickets_server_idx on kitchen_tickets (shop_id, outlet_id, received_at) where by_server;

create table kitchen_ticket_lines (
  shop_id uuid not null references shops (id),
  id text not null default gen_random_uuid()::text,
  ticket_id text not null,
  src text not null check (src in ('order', 'sale')),
  -- The order line or sale line this is.
  line_id text not null,
  void_id text null,
  kind text not null check (kind in ('new', 'void', 'moved')),
  position integer not null default 0,
  name text not null,
  qty integer not null check (qty >= 1),
  addons jsonb not null default '[]'::jsonb,
  note text not null default '',
  done_at timestamptz null,
  primary key (shop_id, id),
  foreign key (shop_id, ticket_id) references kitchen_tickets (shop_id, id) on delete cascade
);
create index kitchen_ticket_lines_ticket_idx on kitchen_ticket_lines (shop_id, ticket_id);
create unique index kitchen_ticket_lines_once on kitchen_ticket_lines (shop_id, src, line_id) where kind = 'new';
create unique index kitchen_ticket_lines_void_once on kitchen_ticket_lines (shop_id, void_id) where kind = 'void';

create trigger zz_check_tenant_refs before insert or update on kitchen_tickets
  for each row execute function app.check_tenant_refs('sale_id:sales', 'staff_id:staff');
create trigger zz_check_tenant_refs before insert or update on kitchen_ticket_lines
  for each row execute function app.check_tenant_refs('void_id:open_order_voids');

do $do$
declare
  t text;
begin
  foreach t in array array['kitchen_stations', 'kitchen_category_routes', 'kitchen_item_routes', 'kitchen_tickets', 'kitchen_ticket_lines'] loop
    execute format('create trigger aa_stamp_shop before insert or update on %I for each row execute function app.stamp_shop()', t);
    execute format('create trigger ab_assert_writable before insert or update or delete on public.%I
                      for each row execute function app.writable_trigger()', t);
    execute format('alter table %I enable row level security', t);
    execute format('revoke all on %I from public, anon, authenticated', t);
  end loop;
  -- The back office reads the set-up; tickets are reached only through the functions below.
  foreach t in array array['kitchen_stations', 'kitchen_category_routes', 'kitchen_item_routes'] loop
    execute format('create policy shop_isolation on %I for select to authenticated
                    using (shop_id = (select app.active_shop_id()) and shop_id = any ((select app.admin_shop_ids())::uuid[]))', t);
    execute format('grant select on %I to authenticated', t);
  end loop;
end
$do$;

-- ---------------------------------------------------------------------------
-- Routing and ticket making (the tablet's copy of the routing rule: src/domain/kitchen.ts)
-- ---------------------------------------------------------------------------
-- The station of a variant at an outlet, or null when it does not go to the kitchen. A switched-off station takes nothing.
create function app.kitchen_station(p_shop uuid, p_outlet uuid, p_variant text) returns text
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select s.id
  from variants v
  join items i on i.shop_id = p_shop and i.id = v.item_id
  left join kitchen_item_routes ir on ir.shop_id = p_shop and ir.outlet_id = p_outlet and ir.item_id = i.id
  left join kitchen_category_routes cr on cr.shop_id = p_shop and cr.outlet_id = p_outlet and cr.category_id = i.category_id
  join kitchen_stations s on s.shop_id = p_shop and s.outlet_id = p_outlet and s.active
    and s.id = case when ir.item_id is not null then ir.station_id else cr.station_id end
  where v.shop_id = p_shop and v.id = p_variant
$$;

create function app.kitchen_line_name(p_item text, p_variant text, p_weight integer) returns text
language sql immutable set search_path = pg_catalog, public, pg_temp
as $$
  select case when starts_with(p_variant, p_item) then p_variant else p_item || ' ' || p_variant end
      || case when p_weight is null then '' else ' ' || p_weight || ' g' end
$$;

create function app.kitchen_addon_names(p jsonb) returns jsonb
language sql immutable set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(jsonb_agg(e -> 'name' order by n), '[]'::jsonb)
  from jsonb_array_elements(case when jsonb_typeof(p) = 'array' then p else '[]'::jsonb end) with ordinality as x(e, n)
  where jsonb_typeof(e -> 'name') = 'string'
$$;

create function app.kitchen_ticket_insert(p_shop uuid, p_id text, p_outlet uuid, p_station text, p_order text, p_sale text,
  p_kind text, p_number text, p_sent timestamptz, p_device text, p_staff text, p_handled boolean, p_by_server boolean)
returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_table text;
  v_type text := 'dine_in';
  v_queue text;
  v_printer text;
begin
  if p_order is not null then
    select t.name into v_table from open_orders o join dining_tables t on t.shop_id = p_shop and t.id = o.table_id
    where o.shop_id = p_shop and o.id = p_order;
  else
    select s.order_type, coalesce(s.queue_no, s.receipt_no) into v_type, v_queue from sales s where s.shop_id = p_shop and s.id = p_sale;
  end if;
  select printer_device_id into v_printer from kitchen_stations where shop_id = p_shop and id = p_station;
  insert into kitchen_tickets (shop_id, id, outlet_id, station_id, order_id, sale_id, kind, number, order_type, table_name,
                               queue_no, staff_id, staff_name, device_id, sent_at, printed_at, by_server)
  values (p_shop, p_id, p_outlet, p_station, p_order, p_sale, p_kind, p_number, coalesce(v_type, 'takeaway'), v_table, v_queue,
          coalesce(p_staff, ''), coalesce((select name from staff where shop_id = p_shop and id = p_staff), ''), p_device,
          least(coalesce(p_sent, now()), now()),
          case when p_handled or v_printer is null then now() end, p_by_server);
end
$$;

-- This transaction's server-made ticket for one order or sale, station and kind, making it on first use.
create function app.kitchen_server_ticket(p_shop uuid, p_outlet uuid, p_station text, p_order text, p_sale text, p_kind text,
  p_staff text, p_sent timestamptz) returns text
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_id text;
  v_n integer;
  v_day date := (now() at time zone 'Asia/Kuala_Lumpur')::date;
begin
  select id into v_id from kitchen_tickets
  where shop_id = p_shop and station_id = p_station and kind = p_kind and by_server and txn = txid_current()
    and order_id is not distinct from p_order and sale_id is not distinct from p_sale;
  if v_id is not null then
    return v_id;
  end if;
  v_id := gen_random_uuid()::text;
  perform pg_advisory_xact_lock(7420011, hashtext(p_shop::text || p_outlet::text));
  select count(*) + 1 into v_n from kitchen_tickets
  where shop_id = p_shop and outlet_id = p_outlet and by_server
    and received_at >= v_day::timestamp at time zone 'Asia/Kuala_Lumpur'
    and received_at < (v_day + 1)::timestamp at time zone 'Asia/Kuala_Lumpur';
  perform app.kitchen_ticket_insert(p_shop, v_id, p_outlet, p_station, p_order, p_sale, p_kind, 'S-' || v_n, p_sent,
    (select device_id from app_users where user_id = auth.uid() and shop_id = p_shop), p_staff, false, true);
  return v_id;
end
$$;

-- One order line or sale line onto a ticket, unless it is on one already. False when nothing was added.
create function app.kitchen_add_line(p_shop uuid, p_ticket text, p_src text, p_line text, p_kind text, p_void text) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_pos integer;
begin
  select count(*) into v_pos from kitchen_ticket_lines where shop_id = p_shop and ticket_id = p_ticket;
  if p_src = 'order' then
    insert into kitchen_ticket_lines (shop_id, ticket_id, src, line_id, void_id, kind, position, name, qty, addons, note)
    select p_shop, p_ticket, 'order', l.id, p_void, p_kind, v_pos,
           app.kitchen_line_name(l.item_name, l.variant_name, l.weight_g),
           coalesce((select x.qty from open_order_voids x where x.shop_id = p_shop and x.id = p_void), l.qty),
           app.kitchen_addon_names(l.addons), l.note
    from open_order_lines l where l.shop_id = p_shop and l.id = p_line
    on conflict do nothing;
  else
    insert into kitchen_ticket_lines (shop_id, ticket_id, src, line_id, void_id, kind, position, name, qty, addons, note)
    select p_shop, p_ticket, 'sale', l.id, null, p_kind, v_pos,
           app.kitchen_line_name(l.item_name, l.variant_name, l.weight_g), l.qty, app.kitchen_addon_names(l.addons), ''
    from sale_lines l where l.shop_id = p_shop and l.id = p_line
    on conflict do nothing;
  end if;
  return found;
end
$$;

-- The tickets a tablet pushed: [{id, station_id, kind, number, line_ids, void_ids, created_at, handled}]. The text on them comes
-- from the server's own rows, never from the payload. p_strict: a bad ticket refuses the whole action (table rounds); otherwise
-- it is left out (a sale is never refused).
create function app.kitchen_accept(p_shop uuid, p_tickets jsonb, p_outlet uuid, p_order text, p_sale text, p_staff text,
  p_strict boolean) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  t jsonb;
  x jsonb;
  v_id text;
  v_kind text;
  v_station text;
  v_src text := case when p_order is null then 'sale' else 'order' end;
  v_added boolean;
  v_line text;
  v_dev text := require_device();
begin
  if p_tickets is null or jsonb_typeof(p_tickets) = 'null' then
    return;
  end if;
  if jsonb_typeof(p_tickets) <> 'array' or jsonb_array_length(p_tickets) > 100 then
    if p_strict then raise exception 'rejected: bad payload'; end if;
    return;
  end if;
  for t in select value from jsonb_array_elements(p_tickets) loop
    v_id := t ->> 'id';
    v_kind := t ->> 'kind';
    if not app.is_client_id(v_id) or v_kind is null or v_kind not in ('new', 'void') or (v_kind = 'void' and v_src = 'sale')
       or char_length(coalesce(t ->> 'number', '')) not between 1 and 20 then
      if p_strict then raise exception 'rejected: bad payload'; end if;
      continue;
    end if;
    select id into v_station from kitchen_stations where shop_id = p_shop and outlet_id = p_outlet and id = t ->> 'station_id';
    if v_station is null then
      if p_strict then raise exception 'rejected: unknown kitchen station'; end if;
      continue;
    end if;
    continue when exists (select 1 from kitchen_tickets k where k.shop_id = p_shop and k.id = v_id);
    perform app.kitchen_ticket_insert(p_shop, v_id, p_outlet, v_station, p_order, p_sale, v_kind, t ->> 'number',
      (t ->> 'created_at')::timestamptz, v_dev, p_staff, coalesce(t -> 'handled' = 'true'::jsonb, false), false);
    v_added := false;
    if v_kind = 'new' then
      for x in select value from jsonb_array_elements(case when jsonb_typeof(t -> 'line_ids') = 'array' then t -> 'line_ids' else '[]'::jsonb end) loop
        v_line := x #>> '{}';
        if (v_src = 'order' and exists (select 1 from open_order_lines l where l.shop_id = p_shop and l.order_id = p_order and l.id = v_line))
           or (v_src = 'sale' and exists (select 1 from sale_lines l where l.shop_id = p_shop and l.sale_id = p_sale and l.id = v_line)) then
          v_added := app.kitchen_add_line(p_shop, v_id, v_src, v_line, 'new', null) or v_added;
        end if;
      end loop;
    else
      for x in select value from jsonb_array_elements(case when jsonb_typeof(t -> 'void_ids') = 'array' then t -> 'void_ids' else '[]'::jsonb end) loop
        -- Only where the line was sent: its 'new' ticket's station.
        select v.line_id into v_line from open_order_voids v
        join kitchen_ticket_lines kl on kl.shop_id = p_shop and kl.src = 'order' and kl.line_id = v.line_id and kl.kind = 'new'
        join kitchen_tickets k on k.shop_id = p_shop and k.id = kl.ticket_id and k.station_id = v_station
        where v.shop_id = p_shop and v.order_id = p_order and v.id = x #>> '{}';
        if v_line is not null then
          v_added := app.kitchen_add_line(p_shop, v_id, 'order', v_line, 'void', x #>> '{}') or v_added;
        end if;
      end loop;
    end if;
    if not v_added then
      delete from kitchen_tickets where shop_id = p_shop and id = v_id;
    end if;
  end loop;
end
$$;

create function app.kitchen_accept_sale(p_shop uuid, p jsonb) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  s sales;
begin
  if jsonb_typeof(p -> 'tickets') is distinct from 'array' then
    return;
  end if;
  select * into s from sales where shop_id = p_shop and id = p -> 'sale' ->> 'id';
  if not found or s.source <> 'counter' or s.open_order_id is not null or s.status <> 'completed' then
    return;
  end if;
  perform app.kitchen_accept(p_shop, p -> 'tickets', s.outlet_id, null, s.id, s.staff_id, false);
exception when others then
  raise warning 'kitchen tickets of sale % skipped: %', p -> 'sale' ->> 'id', sqlerrm;
end
$$;

select app.patch_function_text('public.sync_push_sale(jsonb)'::regprocedure,
$f$return finish_action(p, 'sale',$f$,
$f$perform app.kitchen_accept_sale(v_shop, p);
  return finish_action(p, 'sale',$f$);

select app.patch_function_text('public.sync_push_order(jsonb)'::regprocedure,
$f$  if v_changed then
    perform app.settle_order(v_shop, v_id);$f$,
$f$  perform app.kitchen_accept(v_shop, p -> 'tickets', o.outlet_id, v_id, null,
    coalesce(p -> 'lines' -> 0 ->> 'staff_id', p -> 'voids' -> 0 ->> 'staff_id'), true);
  if v_changed then
    perform app.settle_order(v_shop, v_id);$f$);

-- ---------------------------------------------------------------------------
-- The sweep: whatever was not ticketed by the sender, checked as the transaction commits.
-- ---------------------------------------------------------------------------
create function app.kitchen_sweep_order_line() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  o open_orders;
  v_station text;
begin
  if not exists (select 1 from kitchen_stations where shop_id = new.shop_id)
     or exists (select 1 from kitchen_ticket_lines k where k.shop_id = new.shop_id and k.src = 'order' and k.line_id = new.id and k.kind = 'new') then
    return null;
  end if;
  select * into o from open_orders where shop_id = new.shop_id
    and id = (select l.order_id from open_order_lines l where l.shop_id = new.shop_id and l.id = new.id);
  v_station := app.kitchen_station(new.shop_id, o.outlet_id, new.variant_id);
  if v_station is not null then
    perform app.kitchen_add_line(new.shop_id,
      app.kitchen_server_ticket(new.shop_id, o.outlet_id, v_station, o.id, null, 'new', new.staff_id, new.added_at),
      'order', new.id, 'new', null);
  end if;
  return null;
exception when others then
  raise warning 'kitchen ticket of order line % skipped: %', new.id, sqlerrm;
  return null;
end
$$;
create constraint trigger zz_kitchen after insert on open_order_lines
  deferrable initially deferred for each row execute function app.kitchen_sweep_order_line();

create function app.kitchen_sweep_void() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  k kitchen_tickets;
begin
  if exists (select 1 from kitchen_ticket_lines x where x.shop_id = new.shop_id and x.void_id = new.id and x.kind = 'void') then
    return null;
  end if;
  select t.* into k from kitchen_ticket_lines l join kitchen_tickets t on t.shop_id = new.shop_id and t.id = l.ticket_id
  where l.shop_id = new.shop_id and l.src = 'order' and l.line_id = new.line_id and l.kind = 'new';
  if found then
    perform app.kitchen_add_line(new.shop_id,
      app.kitchen_server_ticket(new.shop_id, k.outlet_id, k.station_id,
        (select l.order_id from open_order_lines l where l.shop_id = new.shop_id and l.id = new.line_id),
        null, 'void', new.staff_id, new.created_at),
      'order', new.line_id, 'void', new.id);
  end if;
  return null;
exception when others then
  raise warning 'kitchen void ticket % skipped: %', new.id, sqlerrm;
  return null;
end
$$;
create constraint trigger zz_kitchen after insert on open_order_voids
  deferrable initially deferred for each row execute function app.kitchen_sweep_void();

create function app.kitchen_sweep_sale_line() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  s sales;
  v_station text;
begin
  if not exists (select 1 from kitchen_stations where shop_id = new.shop_id)
     or exists (select 1 from kitchen_ticket_lines k where k.shop_id = new.shop_id and k.src = 'sale' and k.line_id = new.id and k.kind = 'new') then
    return null;
  end if;
  select * into s from sales where shop_id = new.shop_id and id = new.sale_id;
  -- A table order's payment was sent to the kitchen when its rounds were; a pre-order is not cooked to order here.
  if not found or s.source <> 'counter' or s.open_order_id is not null or s.status <> 'completed' then
    return null;
  end if;
  v_station := app.kitchen_station(new.shop_id, s.outlet_id, new.variant_id);
  if v_station is not null then
    perform app.kitchen_add_line(new.shop_id,
      app.kitchen_server_ticket(new.shop_id, s.outlet_id, v_station, null, s.id, 'new', s.staff_id, s.created_at),
      'sale', new.id, 'new', null);
  end if;
  return null;
exception when others then
  raise warning 'kitchen ticket of sale line % skipped: %', new.id, sqlerrm;
  return null;
end
$$;
create constraint trigger zz_kitchen after insert on sale_lines
  deferrable initially deferred for each row execute function app.kitchen_sweep_sale_line();

-- A voided counter sale: the stations that got it are told.
create function app.kitchen_sale_voided() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  r record;
  v_ticket text;
begin
  if not coalesce(new.is_void, false) then
    return null;
  end if;
  for r in
    select k.outlet_id, k.station_id, l.line_id, l.name, l.qty, l.addons
    from kitchen_tickets k join kitchen_ticket_lines l on l.shop_id = new.shop_id and l.ticket_id = k.id and l.kind = 'new'
    where k.shop_id = new.shop_id and k.sale_id = new.sale_id and k.kind = 'new'
    order by k.station_id, l.position
  loop
    v_ticket := app.kitchen_server_ticket(new.shop_id, r.outlet_id, r.station_id, null, new.sale_id, 'void', new.staff_id, new.created_at);
    insert into kitchen_ticket_lines (shop_id, ticket_id, src, line_id, kind, position, name, qty, addons)
    select new.shop_id, v_ticket, 'sale', r.line_id, 'void', count(*), r.name, r.qty, r.addons
    from kitchen_ticket_lines x where x.shop_id = new.shop_id and x.ticket_id = v_ticket;
  end loop;
  return null;
exception when others then
  raise warning 'kitchen void of sale % skipped: %', new.sale_id, sqlerrm;
  return null;
end
$$;
create trigger zz_kitchen after insert on refunds for each row execute function app.kitchen_sale_voided();

-- A table move or merge: every station with something still on the order gets a MOVED ticket.
create function app.kitchen_order_moved() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_order text := new.id;
  v_from text;
  v_to text;
  v_ticket text;
  r record;
begin
  if new.status = 'merged' and old.status <> 'merged' then
    v_order := new.merged_into;
    select name into v_from from dining_tables where shop_id = new.shop_id and id = old.table_id;
    select t.name into v_to from open_orders o join dining_tables t on t.shop_id = new.shop_id and t.id = o.table_id
    where o.shop_id = new.shop_id and o.id = new.merged_into;
  elsif new.table_id is distinct from old.table_id then
    select name into v_from from dining_tables where shop_id = new.shop_id and id = old.table_id;
    select name into v_to from dining_tables where shop_id = new.shop_id and id = new.table_id;
  else
    return null;
  end if;
  if v_from is distinct from v_to then
    for r in
      select k.station_id, k.outlet_id, l.line_id, l.name, l.addons, l.note, app.order_left(new.shop_id, l.line_id) as left_qty
      from kitchen_tickets k join kitchen_ticket_lines l on l.shop_id = new.shop_id and l.ticket_id = k.id and l.kind = 'new'
      where k.shop_id = new.shop_id and k.order_id = old.id and k.kind = 'new' and app.order_left(new.shop_id, l.line_id) > 0
      order by k.station_id, k.sent_at, l.position
    loop
      v_ticket := app.kitchen_server_ticket(new.shop_id, r.outlet_id, r.station_id, v_order, null, 'moved', new.opened_by, now());
      update kitchen_tickets set from_table_name = v_from, table_name = v_to where shop_id = new.shop_id and id = v_ticket;
      insert into kitchen_ticket_lines (shop_id, ticket_id, src, line_id, kind, position, name, qty, addons, note)
      select new.shop_id, v_ticket, 'order', r.line_id, 'moved', count(*), r.name, r.left_qty, r.addons, r.note
      from kitchen_ticket_lines x where x.shop_id = new.shop_id and x.ticket_id = v_ticket;
    end loop;
  end if;
  if v_order <> old.id then
    update kitchen_tickets set order_id = v_order where shop_id = new.shop_id and order_id = old.id;
  end if;
  return null;
exception when others then
  raise warning 'kitchen move ticket of order % skipped: %', new.id, sqlerrm;
  return null;
end
$$;
create trigger zz_kitchen after update of table_id, status on open_orders for each row execute function app.kitchen_order_moved();

-- ---------------------------------------------------------------------------
-- What a ticket looks like to a screen or a printer. No prices.
-- ---------------------------------------------------------------------------
create function app.kitchen_ticket_json(k kitchen_tickets) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select jsonb_build_object(
    'id', k.id, 'stationId', k.station_id, 'kind', k.kind, 'number', k.number, 'orderType', k.order_type,
    'tableName', k.table_name, 'fromTableName', k.from_table_name, 'queueNo', k.queue_no, 'staffName', k.staff_name,
    'sentAt', k.sent_at, 'doneAt', k.done_at,
    'lines', coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name, 'qty', l.qty, 'addons', l.addons,
                                          'note', l.note, 'doneAt', l.done_at) order by l.position, l.id)
                       from kitchen_ticket_lines l where l.shop_id = k.shop_id and l.ticket_id = k.id), '[]'::jsonb))
$$;

-- ---------------------------------------------------------------------------
-- The kitchen display's two calls
-- ---------------------------------------------------------------------------
create function app.require_kitchen(out v_shop uuid, out v_outlet uuid)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  u app_users;
begin
  select * into u from app_users where user_id = auth.uid();
  if not found or u.role <> 'kitchen' then
    raise exception 'rejected: not a kitchen display';
  end if;
  if u.revoked_at is not null then
    raise exception 'rejected: device revoked';
  end if;
  v_shop := u.shop_id;
  v_outlet := app.device_outlet(u.shop_id, u.device_id);
end
$$;

create function kitchen_state() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid;
  v_outlet uuid;
begin
  select r.v_shop, r.v_outlet into v_shop, v_outlet from app.require_kitchen() r;
  return jsonb_build_object(
    'now', now(),
    'outletName', (select name from outlets where shop_id = v_shop and id = v_outlet),
    'stations', coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name, 'amberMin', s.amber_min, 'redMin', s.red_min,
                             'active', s.active) order by s.sort_order, s.name, s.id)
                          from kitchen_stations s where s.shop_id = v_shop and s.outlet_id = v_outlet), '[]'::jsonb),
    'open', coalesce((select jsonb_agg(app.kitchen_ticket_json(k) order by k.sent_at, k.number, k.id) from (
                        select * from kitchen_tickets t where t.shop_id = v_shop and t.outlet_id = v_outlet and t.done_at is null
                          and greatest(t.sent_at, t.received_at) > now() - interval '18 hours'
                        order by t.sent_at limit 100) k), '[]'::jsonb),
    'recall', coalesce((select jsonb_agg(app.kitchen_ticket_json(k) order by k.done_at desc, k.id) from (
                          select * from kitchen_tickets t where t.shop_id = v_shop and t.outlet_id = v_outlet and t.done_at is not null
                          order by t.done_at desc limit 20) k), '[]'::jsonb));
end
$$;

-- {ticket_id, line_id?, done}. Undo works for two minutes after it was marked done.
create function kitchen_mark(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid;
  v_outlet uuid;
  k kitchen_tickets;
  v_line text := p ->> 'line_id';
  v_done boolean;
begin
  select r.v_shop, r.v_outlet into v_shop, v_outlet from app.require_kitchen() r;
  if not app.shop_can_sync(v_shop) then
    raise exception 'sync_suspended: the subscription has lapsed' using errcode = 'PT402';
  end if;
  if jsonb_typeof(p -> 'done') is distinct from 'boolean' then
    raise exception 'rejected: bad payload';
  end if;
  v_done := (p ->> 'done')::boolean;
  select * into k from kitchen_tickets where shop_id = v_shop and outlet_id = v_outlet and id = p ->> 'ticket_id' for update;
  if not found then
    raise exception 'rejected: unknown ticket';
  end if;
  if v_line is not null and not exists (select 1 from kitchen_ticket_lines where shop_id = v_shop and ticket_id = k.id and id = v_line) then
    raise exception 'rejected: unknown ticket';
  end if;
  if v_done then
    update kitchen_ticket_lines set done_at = coalesce(done_at, now())
    where shop_id = v_shop and ticket_id = k.id and (v_line is null or id = v_line);
  else
    if exists (select 1 from kitchen_ticket_lines where shop_id = v_shop and ticket_id = k.id and (v_line is null or id = v_line)
                 and done_at < now() - interval '2 minutes') and (v_line is not null or k.done_at < now() - interval '2 minutes') then
      raise exception 'rejected: too late to undo';
    end if;
    update kitchen_ticket_lines set done_at = null where shop_id = v_shop and ticket_id = k.id and (v_line is null or id = v_line);
  end if;
  update kitchen_tickets t set done_at = case
      when exists (select 1 from kitchen_ticket_lines l where l.shop_id = v_shop and l.ticket_id = k.id and l.done_at is null) then null
      else coalesce(t.done_at, now()) end
  where t.shop_id = v_shop and t.id = k.id;
  return jsonb_build_object('status', 'ok');
end
$$;

-- ---------------------------------------------------------------------------
-- Counter tablets: stations and routes, tickets waiting for this tablet's printer, and its own that nobody has printed
-- ---------------------------------------------------------------------------
create function sync_kitchen() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_dev text;
  v_outlet uuid;
begin
  v_dev := require_device();
  v_outlet := app.device_outlet(v_shop, v_dev);
  return jsonb_build_object(
    'stations', coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name, 'printerDeviceId', s.printer_device_id)
                             order by s.sort_order, s.name, s.id)
                          from kitchen_stations s where s.shop_id = v_shop and s.outlet_id = v_outlet and s.active), '[]'::jsonb),
    'categoryRoutes', coalesce((select jsonb_object_agg(r.category_id, r.station_id) from kitchen_category_routes r
                                where r.shop_id = v_shop and r.outlet_id = v_outlet), '{}'::jsonb),
    'itemRoutes', coalesce((select jsonb_object_agg(r.item_id, r.station_id) from kitchen_item_routes r
                            where r.shop_id = v_shop and r.outlet_id = v_outlet), '{}'::jsonb),
    'jobs', coalesce((select jsonb_agg(app.kitchen_ticket_json(k) order by k.received_at, k.id) from (
                        select t.* from kitchen_tickets t
                        join kitchen_stations s on s.shop_id = v_shop and s.id = t.station_id and s.printer_device_id = v_dev
                        where t.shop_id = v_shop and t.outlet_id = v_outlet and t.printed_at is null
                          and t.received_at > now() - interval '12 hours'
                        order by t.received_at limit 30) k), '[]'::jsonb),
    'unprinted', coalesce((select jsonb_agg(jsonb_build_object('id', t.id, 'number', t.number, 'stationName', s.name,
                              'printerDeviceId', s.printer_device_id) order by t.received_at, t.id)
                           from kitchen_tickets t
                           join kitchen_stations s on s.shop_id = v_shop and s.id = t.station_id
                             and s.printer_device_id is not null and s.printer_device_id <> v_dev
                           where t.shop_id = v_shop and t.outlet_id = v_outlet and t.device_id = v_dev and t.printed_at is null
                             and t.received_at between now() - interval '12 hours' and now() - interval '1 minute'), '[]'::jsonb));
end
$$;

-- {ticket_id}: this tablet printed it.
create function kitchen_ack_print(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_dev text;
begin
  v_dev := require_device();
  if not app.shop_can_sync(v_shop) then
    raise exception 'sync_suspended: the subscription has lapsed' using errcode = 'PT402';
  end if;
  update kitchen_tickets t set printed_at = coalesce(t.printed_at, now())
  where t.shop_id = v_shop and t.id = p ->> 'ticket_id'
    and exists (select 1 from kitchen_stations s where s.shop_id = v_shop and s.id = t.station_id and s.printer_device_id = v_dev);
  return jsonb_build_object('status', 'ok');
end
$$;

-- ---------------------------------------------------------------------------
-- Back office
-- ---------------------------------------------------------------------------
-- {id?, outlet_id, name, printer_device_id?, amber_min?, red_min?, sort_order?, active?}
create function bo_save_kitchen_station(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_outlet uuid;
  v_id text := nullif(p ->> 'id', '');
  v_name text := btrim(coalesce(p ->> 'name', ''));
  v_printer text := nullif(p ->> 'printer_device_id', '');
  v_active boolean := coalesce((p ->> 'active')::boolean, true);
  v_amber integer;
  v_red integer;
  old kitchen_stations;
  v_new kitchen_stations;
begin
  perform require_owner();
  perform app.assert_bo_permission('settings');
  perform app.assert_shop_writable(v_shop);
  if v_name = '' or char_length(v_name) > 30 then
    raise exception 'rejected: bad name';
  end if;
  if v_id is not null then
    select * into old from kitchen_stations where shop_id = v_shop and id = v_id for update;
    if not found then
      raise exception 'rejected: unknown station';
    end if;
    v_outlet := old.outlet_id;
  else
    v_outlet := app.require_outlet(v_shop, p ->> 'outlet_id');
  end if;
  v_amber := coalesce((p ->> 'amber_min')::integer, old.amber_min, 10);
  v_red := coalesce((p ->> 'red_min')::integer, old.red_min, 20);
  if v_amber not between 1 and 600 or v_red not between 1 and 600 or v_red < v_amber then
    raise exception 'rejected: bad times';
  end if;
  if v_printer is not null and v_printer is distinct from old.printer_device_id
     and not exists (select 1 from app_users u where u.shop_id = v_shop and u.role = 'device' and u.revoked_at is null
                       and u.device_id = v_printer and app.device_outlet(v_shop, u.device_id) = v_outlet) then
    raise exception 'rejected: unknown printer tablet';
  end if;
  if v_active and exists (select 1 from kitchen_stations s where s.shop_id = v_shop and s.outlet_id = v_outlet and s.active
                            and lower(s.name) = lower(v_name) and s.id is distinct from v_id) then
    raise exception 'rejected: that name is already used';
  end if;
  insert into kitchen_stations (shop_id, id, outlet_id, name, sort_order, printer_device_id, amber_min, red_min, active)
  values (v_shop, coalesce(v_id, gen_random_uuid()::text), v_outlet, v_name,
          coalesce((p ->> 'sort_order')::integer, old.sort_order, 0), v_printer, v_amber, v_red, v_active)
  on conflict (shop_id, id) do update set name = excluded.name, sort_order = excluded.sort_order,
    printer_device_id = excluded.printer_device_id, amber_min = excluded.amber_min, red_min = excluded.red_min,
    active = excluded.active
  returning * into v_new;
  -- Tickets waiting for a printer that is no longer there are not printed later on some other tablet.
  if v_id is not null and old.printer_device_id is distinct from v_printer then
    update kitchen_tickets set printed_at = now() where shop_id = v_shop and station_id = v_id and printed_at is null;
  end if;
  perform app.audit_write(v_shop, 'kitchen_station.save', 'kitchen_station', v_new.id, to_jsonb(old) - 'shop_id', to_jsonb(v_new) - 'shop_id');
  return to_jsonb(v_new) - 'shop_id';
exception
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$$;

-- {outlet_id, category_id, station_id|null} or {outlet_id, item_id, mode: 'inherit'|'none'|'station', station_id?}
create function bo_save_kitchen_route(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_outlet uuid;
  v_station text := nullif(p ->> 'station_id', '');
  v_cat text := nullif(p ->> 'category_id', '');
  v_item text := nullif(p ->> 'item_id', '');
  v_mode text := p ->> 'mode';
  v_before jsonb;
begin
  perform require_owner();
  perform app.assert_bo_permission('settings');
  perform app.assert_shop_writable(v_shop);
  v_outlet := app.require_outlet(v_shop, p ->> 'outlet_id');
  if (v_cat is null) = (v_item is null) then
    raise exception 'rejected: bad payload';
  end if;
  if v_station is not null and not exists (select 1 from kitchen_stations where shop_id = v_shop and outlet_id = v_outlet and id = v_station) then
    raise exception 'rejected: unknown station';
  end if;
  if v_cat is not null then
    if not exists (select 1 from categories where shop_id = v_shop and id = v_cat) then
      raise exception 'rejected: unknown category';
    end if;
    select to_jsonb(r) - 'shop_id' into v_before from kitchen_category_routes r
    where r.shop_id = v_shop and r.outlet_id = v_outlet and r.category_id = v_cat;
    if v_station is null then
      delete from kitchen_category_routes where shop_id = v_shop and outlet_id = v_outlet and category_id = v_cat;
    else
      insert into kitchen_category_routes (shop_id, outlet_id, category_id, station_id) values (v_shop, v_outlet, v_cat, v_station)
      on conflict (shop_id, outlet_id, category_id) do update set station_id = excluded.station_id;
    end if;
  else
    if not exists (select 1 from items where shop_id = v_shop and id = v_item) then
      raise exception 'rejected: unknown item';
    end if;
    if v_mode is null or v_mode not in ('inherit', 'none', 'station') or (v_mode = 'station' and v_station is null) then
      raise exception 'rejected: bad payload';
    end if;
    select to_jsonb(r) - 'shop_id' into v_before from kitchen_item_routes r
    where r.shop_id = v_shop and r.outlet_id = v_outlet and r.item_id = v_item;
    if v_mode = 'inherit' then
      delete from kitchen_item_routes where shop_id = v_shop and outlet_id = v_outlet and item_id = v_item;
    else
      insert into kitchen_item_routes (shop_id, outlet_id, item_id, station_id)
      values (v_shop, v_outlet, v_item, case when v_mode = 'station' then v_station end)
      on conflict (shop_id, outlet_id, item_id) do update set station_id = excluded.station_id;
    end if;
  end if;
  perform app.audit_write(v_shop, 'kitchen_route.save', case when v_cat is null then 'item' else 'category' end,
    coalesce(v_cat, v_item), v_before,
    jsonb_build_object('outlet_id', v_outlet, 'station_id', v_station, 'mode', v_mode));
  return jsonb_build_object('status', 'ok');
end
$$;

create function bo_provision_kitchen(p_email text, p_device_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  uid uuid;
  existing app_users;
begin
  perform require_owner();
  perform app.assert_bo_permission('settings');
  perform app.assert_shop_writable(v_shop);
  select id into uid from auth.users where lower(email) = lower(btrim(coalesce(p_email, '')));
  if uid is null then
    raise exception 'rejected: unknown login';
  end if;
  if p_device_id is null or p_device_id !~ '^[A-Z0-9]{1,8}$' then
    raise exception 'rejected: bad payload';
  end if;
  if p_device_id = 'BO' then
    raise exception 'rejected: reserved device id';
  end if;
  if exists (select 1 from shop_members where user_id = uid) then
    raise exception 'rejected: not a device user';
  end if;
  select * into existing from app_users where user_id = uid;
  if found and existing.shop_id <> v_shop then
    raise exception 'rejected: device login belongs to another shop';
  end if;
  if found and existing.role <> 'kitchen' then
    raise exception 'rejected: that login is a counter tablet';
  end if;
  if exists (select 1 from app_users where shop_id = v_shop and device_id = p_device_id and user_id <> uid) then
    raise exception 'rejected: device id in use';
  end if;
  insert into app_users (shop_id, user_id, role, device_id, revoked_at)
  values (v_shop, uid, 'kitchen', p_device_id, null)
  on conflict (user_id) do update set device_id = excluded.device_id, revoked_at = null;
  perform app.audit_write(v_shop, 'device.provision_kitchen', 'device', p_device_id, null, jsonb_build_object('email', p_email));
end
$$;

revoke all on function app.kitchen_station(uuid, uuid, text), app.kitchen_line_name(text, text, integer), app.kitchen_addon_names(jsonb),
  app.kitchen_ticket_insert(uuid, text, uuid, text, text, text, text, text, timestamptz, text, text, boolean, boolean),
  app.kitchen_server_ticket(uuid, uuid, text, text, text, text, text, timestamptz),
  app.kitchen_add_line(uuid, text, text, text, text, text),
  app.kitchen_accept(uuid, jsonb, uuid, text, text, text, boolean), app.kitchen_accept_sale(uuid, jsonb),
  app.kitchen_sweep_order_line(), app.kitchen_sweep_void(), app.kitchen_sweep_sale_line(), app.kitchen_sale_voided(),
  app.kitchen_order_moved(), app.kitchen_ticket_json(kitchen_tickets), app.require_kitchen()
  from public, anon, authenticated;
revoke all on function kitchen_state(), kitchen_mark(jsonb), sync_kitchen(), kitchen_ack_print(jsonb),
  bo_save_kitchen_station(jsonb), bo_save_kitchen_route(jsonb), bo_provision_kitchen(text, text) from public, anon, authenticated;
grant execute on function kitchen_state(), kitchen_mark(jsonb), sync_kitchen(), kitchen_ack_print(jsonb),
  bo_save_kitchen_station(jsonb), bo_save_kitchen_route(jsonb), bo_provision_kitchen(text, text) to authenticated;

select app.apply_permission_gates();
select app.assert_permission_gates();
