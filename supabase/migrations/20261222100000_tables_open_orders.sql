-- Tables and open orders.

-- The dashboard's key figures carry the service charge, as the other reports do. Both overloads.
do $do$
declare
  f regprocedure;
begin
  foreach f in array array['public.bo_dashboard(date,date,text,text)', 'public.bo_dashboard(date,date,text,text,uuid)']::regprocedure[]
  loop
    perform app.patch_function_text(f,
      $f$x.payment_method as m, x.status, x.total_sen, x.sst_sen,$f$,
      $f$x.payment_method as m, x.status, x.total_sen, x.sst_sen, x.service_charge_sen,$f$);
    perform app.patch_function_text(f,
      $f$disc::bigint as disc, items$f$,
      $f$disc::bigint as disc, items, service_charge_sen::bigint as sc$f$);
    perform app.patch_function_text(f,
      $f$r.total_sen::bigint, 0, 0, 0$f$,
      $f$r.total_sen::bigint, 0, 0, 0, 0$f$);
    perform app.patch_function_text(f,
      $f$p.due_sen::bigint, 0, 0, 0$f$,
      $f$p.due_sen::bigint, 0, 0, 0, 0$f$);
    perform app.patch_function_text(f,
      $f$'sstSen', coalesce(sum(sst) filter (where kind = 'sale'), 0),$f$,
      $f$'sstSen', coalesce(sum(sst) filter (where kind = 'sale'), 0),
        'serviceChargeSen', coalesce(sum(sc) filter (where kind = 'sale'), 0),$f$);
  end loop;
end
$do$;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
-- Ids are made by the client, so they are unique per shop only: another shop's id is simply unknown here.
create table floor_areas (
  shop_id uuid not null references shops (id),
  id text not null,
  outlet_id uuid not null,
  name text not null check (btrim(name) <> '' and char_length(name) <= 40),
  sort_order integer not null default 0,
  active boolean not null default true,
  primary key (shop_id, id),
  foreign key (shop_id, outlet_id) references outlets (shop_id, id)
);
create table dining_tables (
  shop_id uuid not null references shops (id),
  id text not null,
  outlet_id uuid not null,
  area_id text not null,
  name text not null check (btrim(name) <> '' and char_length(name) <= 20),
  seats integer not null default 2 check (seats between 1 and 100),
  pos_x integer not null default 0 check (pos_x between 0 and 99),
  pos_y integer not null default 0 check (pos_y between 0 and 99),
  active boolean not null default true,
  primary key (shop_id, id),
  foreign key (shop_id, outlet_id) references outlets (shop_id, id),
  foreign key (shop_id, area_id) references floor_areas (shop_id, id)
);
create index dining_tables_outlet_idx on dining_tables (shop_id, outlet_id);

-- 'closed': nothing left to pay (paid, or every line voided). 'merged': its lines moved to merged_into.
create table open_orders (
  shop_id uuid not null references shops (id),
  id text not null,
  outlet_id uuid not null,
  table_id text not null,
  device_id text not null,
  opened_by text not null,
  status text not null default 'open' check (status in ('open', 'closed', 'merged')),
  version integer not null default 1,
  merged_into text null,
  created_at timestamptz not null,
  updated_at timestamptz not null default now(),
  primary key (shop_id, id),
  foreign key (shop_id, outlet_id) references outlets (shop_id, id),
  foreign key (shop_id, table_id) references dining_tables (shop_id, id)
);
create index open_orders_open_idx on open_orders (shop_id, outlet_id) where status = 'open';

-- Append-only. The price is fixed when the line is added.
create table open_order_lines (
  shop_id uuid not null references shops (id),
  id text not null,
  order_id text not null,
  variant_id text not null,
  item_name text not null,
  variant_name text not null,
  qty integer not null check (qty between 1 and 100000),
  unit_price_sen integer not null check (unit_price_sen between 0 and 100000000),
  addons jsonb not null default '[]'::jsonb,
  open_price_sen integer null,
  weight_g integer null,
  note text not null default '',
  staff_id text not null,
  device_id text not null,
  added_at timestamptz not null,
  primary key (shop_id, id),
  foreign key (shop_id, order_id) references open_orders (shop_id, id)
);
create index open_order_lines_order_idx on open_order_lines (shop_id, order_id);

create table open_order_voids (
  shop_id uuid not null references shops (id),
  id text not null,
  order_id text not null,
  line_id text not null,
  qty integer not null check (qty >= 1),
  reason text not null check (btrim(reason) <> '' and char_length(reason) <= 200),
  staff_id text not null,
  approved_by text null,
  device_id text not null,
  created_at timestamptz not null,
  primary key (shop_id, id),
  foreign key (shop_id, order_id) references open_orders (shop_id, id),
  foreign key (shop_id, line_id) references open_order_lines (shop_id, id)
);
create index open_order_voids_line_idx on open_order_voids (shop_id, line_id);

-- What each sale paid of each line.
create table open_order_payments (
  shop_id uuid not null references shops (id),
  sale_id text not null,
  line_id text not null,
  qty integer not null check (qty >= 1),
  primary key (shop_id, sale_id, line_id),
  foreign key (shop_id, line_id) references open_order_lines (shop_id, id)
);
create index open_order_payments_line_idx on open_order_payments (shop_id, line_id);

create trigger zz_check_tenant_refs before insert or update on open_orders
  for each row execute function app.check_tenant_refs('opened_by:staff');
create trigger zz_check_tenant_refs before insert or update on open_order_lines
  for each row execute function app.check_tenant_refs('staff_id:staff', 'variant_id:variants');
create trigger zz_check_tenant_refs before insert or update on open_order_voids
  for each row execute function app.check_tenant_refs('approved_by:staff', 'staff_id:staff');
create trigger zz_check_tenant_refs before insert or update on open_order_payments
  for each row execute function app.check_tenant_refs('sale_id:sales');

-- No key or check on open_order_id: a sale is never refused over it. Every lookup is by shop, and an unknown one is flagged.
alter table sales
  add column open_order_id text null,
  add column open_order_items jsonb null;

do $do$
declare
  t text;
begin
  foreach t in array array['floor_areas', 'dining_tables', 'open_orders', 'open_order_lines', 'open_order_voids', 'open_order_payments'] loop
    execute format('create trigger aa_stamp_shop before insert or update on %I for each row execute function app.stamp_shop()', t);
    execute format('create trigger ab_assert_writable before insert or update or delete on public.%I
                      for each row execute function app.writable_trigger()', t);
    execute format('alter table %I enable row level security', t);
    execute format('revoke all on %I from public, anon, authenticated', t);
  end loop;
  -- Tablets read through sync_floor(); only the shop's admins read the tables.
  foreach t in array array['floor_areas', 'dining_tables', 'open_orders', 'open_order_lines', 'open_order_voids'] loop
    execute format('create policy shop_isolation on %I for select to authenticated
                    using (shop_id = (select app.active_shop_id()) and shop_id = any ((select app.admin_shop_ids())::uuid[]))', t);
    execute format('grant select on %I to authenticated', t);
  end loop;
end
$do$;

-- ---------------------------------------------------------------------------
-- Order rules (the tablet's copy: src/domain/openOrder.ts)
-- ---------------------------------------------------------------------------
create function app.order_left(p_shop uuid, p_line text) returns bigint
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select l.qty::bigint
       - coalesce((select sum(v.qty) from open_order_voids v where v.shop_id = p_shop and v.line_id = p_line), 0)
       - coalesce((select sum(x.qty) from open_order_payments x where x.shop_id = p_shop and x.line_id = p_line), 0)
  from open_order_lines l where l.shop_id = p_shop and l.id = p_line
$$;

-- The order an id stands for now: a merged order's lines are on the one it was merged into. Null when unknown.
create function app.live_order(p_shop uuid, p_id text) returns text
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  o open_orders;
  v_id text := p_id;
begin
  for i in 1..100 loop
    select * into o from open_orders where shop_id = p_shop and id = v_id;
    if not found then
      return null;
    end if;
    if o.status <> 'merged' then
      return o.id;
    end if;
    v_id := o.merged_into;
  end loop;
  return null;
end
$$;

-- Open while anything is left to pay; every change moves the version on.
create function app.settle_order(p_shop uuid, p_id text) returns void
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$
  update open_orders o set
    status = case when exists (select 1 from open_order_lines l where l.shop_id = p_shop and l.order_id = p_id)
                   and not exists (select 1 from open_order_lines l where l.shop_id = p_shop and l.order_id = p_id
                                   and app.order_left(p_shop, l.id) > 0)
             then 'closed' else 'open' end,
    version = o.version + 1,
    updated_at = now()
  where o.shop_id = p_shop and o.id = p_id and o.status <> 'merged'
$$;
revoke all on function app.order_left(uuid, text), app.live_order(uuid, text), app.settle_order(uuid, text)
  from public, anon, authenticated;

-- The sale's claim on the order, as {line_id, qty} pairs; anything odd is left out.
create function app.order_items(p_items jsonb) returns table (line_id text, qty bigint)
language sql immutable set search_path = pg_catalog, public, pg_temp
as $$
  select e ->> 'line_id', sum((e ->> 'qty')::bigint)::bigint
  from jsonb_array_elements(case when jsonb_typeof(p_items) = 'array' then p_items else '[]'::jsonb end) e
  where jsonb_typeof(e) = 'object' and jsonb_typeof(e -> 'line_id') = 'string'
    and coalesce(e ->> 'qty', '') ~ '^[1-9][0-9]{0,5}$'
  group by 1
$$;
revoke all on function app.order_items(jsonb) from public, anon, authenticated;

-- A sale is never refused over its table order: money was taken. A second payment of the same units is flagged.
create function app.open_order_review_flags(p_shop uuid, s jsonb) returns text[]
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_order text;
  v_unknown boolean;
  v_twice boolean;
begin
  if coalesce(s ->> 'open_order_id', '') = '' then
    return '{}';
  end if;
  v_order := app.live_order(p_shop, s ->> 'open_order_id');
  if v_order is null then
    return array['open_order_unknown'];
  end if;
  -- Two payments of one order wait for each other here.
  perform 1 from open_orders where shop_id = p_shop and id = v_order for update;
  select coalesce(bool_or(l.id is null), false), coalesce(bool_or(l.id is not null and i.qty > app.order_left(p_shop, i.line_id)), false)
    into v_unknown, v_twice
  from app.order_items(s -> 'open_order_items') i
  left join open_order_lines l on l.shop_id = p_shop and l.id = i.line_id and l.order_id = v_order;
  return case when v_unknown then array['open_order_unknown'] else '{}'::text[] end
      || case when v_twice then array['paid_twice'] else '{}'::text[] end;
end
$$;
revoke all on function app.open_order_review_flags(uuid, jsonb) from public, anon, authenticated;

select app.patch_function_text('public.sync_push_sale(jsonb)'::regprocedure,
$f$app.order_review_flags(v_shop, s, p->'lines');$f$,
$f$app.order_review_flags(v_shop, s, p->'lines') || app.open_order_review_flags(v_shop, s);$f$);

create function app.sales_open_order() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_order text;
begin
  if new.open_order_id is null then
    return null;
  end if;
  v_order := app.live_order(new.shop_id, new.open_order_id);
  if v_order is null then
    return null;
  end if;
  insert into open_order_payments (shop_id, sale_id, line_id, qty)
  select new.shop_id, new.id, l.id, i.qty
  from app.order_items(new.open_order_items) i
  join open_order_lines l on l.shop_id = new.shop_id and l.id = i.line_id and l.order_id = v_order;
  perform app.settle_order(new.shop_id, v_order);
  return null;
end
$$;
revoke all on function app.sales_open_order() from public, anon, authenticated;
create trigger zy_open_order after insert on sales for each row execute function app.sales_open_order();

-- ---------------------------------------------------------------------------
-- Tablet: push lines and voids (queued, works offline)
-- ---------------------------------------------------------------------------
create function app.is_client_id(p text) returns boolean
language sql immutable set search_path = pg_catalog, public, pg_temp
as $$ select coalesce(p ~ '^[A-Za-z0-9:_.-]{1,80}$', false) $$;
revoke all on function app.is_client_id(text) from public, anon, authenticated;

-- {action_id, order: {device_id, id, table_id, opened_by, created_at}, lines: [...], voids: [...]}
create function sync_push_order(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_dev text;
  v_dup jsonb;
  h jsonb := p -> 'order';
  v_lines jsonb := coalesce(p -> 'lines', '[]'::jsonb);
  v_voids jsonb := coalesce(p -> 'voids', '[]'::jsonb);
  e jsonb;
  o open_orders;
  t dining_tables;
  v_id text;
  v_at timestamptz;
  v_by text;
  v_changed boolean := false;
begin
  v_dev := require_device();
  v_dup := begin_action(p, 'order');
  if v_dup is not null then
    return v_dup;
  end if;
  if jsonb_typeof(h) is distinct from 'object' or not app.is_client_id(h ->> 'id')
     or jsonb_typeof(v_lines) <> 'array' or jsonb_typeof(v_voids) <> 'array'
     or jsonb_array_length(v_lines) > 500 or jsonb_array_length(v_voids) > 500 then
    raise exception 'rejected: bad payload';
  end if;
  v_at := (h ->> 'created_at')::timestamptz;
  perform pg_advisory_xact_lock(7420010, hashtext(v_shop::text || (h ->> 'id')));

  v_id := app.live_order(v_shop, h ->> 'id');
  if v_id is null then
    select * into t from dining_tables where shop_id = v_shop and id = h ->> 'table_id';
    if not found then
      raise exception 'rejected: unknown table';
    end if;
    if t.outlet_id is distinct from app.device_outlet(v_shop, v_dev)
       and t.outlet_id is distinct from app.device_outlet_at(v_shop, v_dev, least(v_at, now())) then
      raise exception 'rejected: that table is at another outlet';
    end if;
    v_id := h ->> 'id';
    insert into open_orders (shop_id, id, outlet_id, table_id, device_id, opened_by, created_at)
    values (v_shop, v_id, t.outlet_id, t.id, v_dev, coalesce(h ->> 'opened_by', ''), v_at);
    v_changed := true;
  end if;
  select * into o from open_orders where shop_id = v_shop and id = v_id for update;
  if o.outlet_id is distinct from app.device_outlet(v_shop, v_dev)
     and o.outlet_id is distinct from app.device_outlet_at(v_shop, v_dev, least(v_at, now())) then
    raise exception 'rejected: that table is at another outlet';
  end if;

  for e in select value from jsonb_array_elements(v_lines) loop
    if not app.is_client_id(e ->> 'id') then
      raise exception 'rejected: bad payload';
    end if;
    continue when exists (select 1 from open_order_lines l where l.shop_id = v_shop and l.id = e ->> 'id');
    if not is_int(e -> 'qty') or not is_int(e -> 'unit_price_sen')
       or not addons_valid(coalesce(e -> 'addons', '[]'::jsonb)) then
      raise exception 'rejected: bad payload';
    end if;
    if not exists (select 1 from variants x where x.shop_id = v_shop and x.id = e ->> 'variant_id') then
      raise exception 'rejected: unknown item';
    end if;
    if app.staff_known(e ->> 'staff_id') and not app.staff_can(e ->> 'staff_id', 'sell') then
      raise exception 'rejected: no permission (sell)';
    end if;
    insert into open_order_lines (shop_id, id, order_id, variant_id, item_name, variant_name, qty, unit_price_sen, addons,
                                  open_price_sen, weight_g, note, staff_id, device_id, added_at)
    values (v_shop, e ->> 'id', v_id, e ->> 'variant_id', left(coalesce(e ->> 'item_name', ''), 200),
            left(coalesce(e ->> 'variant_name', ''), 200), (e ->> 'qty')::integer, (e ->> 'unit_price_sen')::integer,
            coalesce(e -> 'addons', '[]'::jsonb), (e ->> 'open_price_sen')::integer, (e ->> 'weight_g')::integer,
            left(coalesce(e ->> 'note', ''), 200), coalesce(e ->> 'staff_id', ''), v_dev, (e ->> 'added_at')::timestamptz);
    v_changed := true;
  end loop;

  for e in select value from jsonb_array_elements(v_voids) loop
    if not app.is_client_id(e ->> 'id') then
      raise exception 'rejected: bad payload';
    end if;
    continue when exists (select 1 from open_order_voids x where x.shop_id = v_shop and x.id = e ->> 'id');
    if not exists (select 1 from open_order_lines l where l.shop_id = v_shop and l.order_id = v_id and l.id = e ->> 'line_id') then
      raise exception 'rejected: unknown order line';
    end if;
    if not is_int(e -> 'qty') or (e ->> 'qty')::bigint < 1 or btrim(coalesce(e ->> 'reason', '')) = '' then
      raise exception 'rejected: bad payload';
    end if;
    if (e ->> 'qty')::bigint > app.order_left(v_shop, e ->> 'line_id') then
      raise exception 'rejected: nothing left to void';
    end if;
    v_by := coalesce(nullif(e ->> 'approved_by', ''), e ->> 'staff_id');
    if app.staff_known(v_by) and not app.staff_can(v_by, 'void_line') then
      raise exception 'rejected: no permission (void_line)';
    end if;
    insert into open_order_voids (shop_id, id, order_id, line_id, qty, reason, staff_id, approved_by, device_id, created_at)
    values (v_shop, e ->> 'id', v_id, e ->> 'line_id', (e ->> 'qty')::integer, left(btrim(e ->> 'reason'), 200),
            coalesce(e ->> 'staff_id', ''), nullif(e ->> 'approved_by', ''), v_dev, (e ->> 'created_at')::timestamptz);
    perform app.audit_write(v_shop, 'order.void', 'open_order', v_id, null,
      jsonb_build_object('line_id', e ->> 'line_id', 'qty', (e ->> 'qty')::integer, 'reason', btrim(e ->> 'reason')),
      e ->> 'staff_id', nullif(e ->> 'approved_by', ''));
    v_changed := true;
  end loop;

  if v_changed then
    perform app.settle_order(v_shop, v_id);
  end if;
  return finish_action(p, 'order', jsonb_build_object('status', 'ok'));
exception
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$$;

-- ---------------------------------------------------------------------------
-- Tablet, online only: the floor as the server has it, move and merge
-- ---------------------------------------------------------------------------
create function sync_floor() returns jsonb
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
    'areas', coalesce((select jsonb_agg(to_jsonb(a) - 'shop_id' order by a.sort_order, a.name, a.id)
                       from floor_areas a where a.shop_id = v_shop and a.outlet_id = v_outlet and a.active), '[]'::jsonb),
    'tables', coalesce((select jsonb_agg(to_jsonb(t) - 'shop_id' order by t.name, t.id)
                        from dining_tables t where t.shop_id = v_shop and t.outlet_id = v_outlet and t.active), '[]'::jsonb),
    'orders', coalesce((
      select jsonb_agg((to_jsonb(o) - 'shop_id') || jsonb_build_object(
        'lines', coalesce((select jsonb_agg(to_jsonb(l) - 'shop_id' - 'order_id' order by l.added_at, l.id)
                           from open_order_lines l where l.shop_id = v_shop and l.order_id = o.id), '[]'::jsonb),
        'voids', coalesce((select jsonb_agg(to_jsonb(v) - 'shop_id' - 'order_id' order by v.created_at, v.id)
                           from open_order_voids v where v.shop_id = v_shop and v.order_id = o.id), '[]'::jsonb),
        'paid', coalesce((select jsonb_object_agg(q.line_id, q.qty) from (
                            select x.line_id, sum(x.qty) as qty from open_order_payments x
                            join open_order_lines l on l.shop_id = v_shop and l.id = x.line_id and l.order_id = o.id
                            where x.shop_id = v_shop group by x.line_id) q), '{}'::jsonb)) order by o.created_at, o.id)
      from open_orders o where o.shop_id = v_shop and o.outlet_id = v_outlet and o.status = 'open'), '[]'::jsonb));
end
$$;

-- {order_id, table_id, base_version, staff_id}
create function order_move(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_dev text;
  o open_orders;
begin
  v_dev := require_device();
  if not app.shop_can_sync(v_shop) then
    raise exception 'sync_suspended: the subscription has lapsed' using errcode = 'PT402';
  end if;
  select * into o from open_orders where shop_id = v_shop and id = p ->> 'order_id' for update;
  if not found or o.outlet_id is distinct from app.device_outlet(v_shop, v_dev) then
    raise exception 'rejected: unknown order';
  end if;
  if o.status <> 'open' or o.version::text is distinct from p ->> 'base_version' then
    raise exception 'rejected: the order changed';
  end if;
  if not exists (select 1 from dining_tables t where t.shop_id = v_shop and t.id = p ->> 'table_id'
                   and t.outlet_id = o.outlet_id and t.active) then
    raise exception 'rejected: unknown table';
  end if;
  update open_orders set table_id = p ->> 'table_id', version = version + 1, updated_at = now() where shop_id = v_shop and id = o.id;
  perform app.audit_write(v_shop, 'order.move', 'open_order', o.id, jsonb_build_object('table_id', o.table_id),
    jsonb_build_object('table_id', p ->> 'table_id'), p ->> 'staff_id');
  return jsonb_build_object('status', 'ok');
end
$$;

-- {source_id, target_id, source_version, target_version, staff_id}
create function order_merge(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_dev text;
  s open_orders;
  t open_orders;
begin
  v_dev := require_device();
  if not app.shop_can_sync(v_shop) then
    raise exception 'sync_suspended: the subscription has lapsed' using errcode = 'PT402';
  end if;
  if p ->> 'source_id' = p ->> 'target_id' then
    raise exception 'rejected: an order cannot be merged with itself';
  end if;
  perform 1 from open_orders where shop_id = v_shop and id in (p ->> 'source_id', p ->> 'target_id') order by id for update;
  select * into s from open_orders where shop_id = v_shop and id = p ->> 'source_id';
  select * into t from open_orders where shop_id = v_shop and id = p ->> 'target_id';
  if s.id is null or t.id is null or s.outlet_id is distinct from app.device_outlet(v_shop, v_dev) or t.outlet_id <> s.outlet_id then
    raise exception 'rejected: unknown order';
  end if;
  if s.status <> 'open' or t.status <> 'open' or s.version::text is distinct from p ->> 'source_version'
     or t.version::text is distinct from p ->> 'target_version' then
    raise exception 'rejected: the order changed';
  end if;
  update open_order_lines set order_id = t.id where shop_id = v_shop and order_id = s.id;
  update open_order_voids set order_id = t.id where shop_id = v_shop and order_id = s.id;
  update open_orders set status = 'merged', merged_into = t.id, version = version + 1, updated_at = now()
  where shop_id = v_shop and id = s.id;
  perform app.settle_order(v_shop, t.id);
  perform app.audit_write(v_shop, 'order.merge', 'open_order', s.id, null, jsonb_build_object('into', t.id), p ->> 'staff_id');
  return jsonb_build_object('status', 'ok');
end
$$;

-- ---------------------------------------------------------------------------
-- Guards
-- ---------------------------------------------------------------------------
select app.patch_function_text('public.bo_set_outlet_active(uuid,boolean)'::regprocedure,
$f$    if exists (select 1 from preorders po $f$,
$f$    if exists (select 1 from open_orders oo where oo.shop_id = v_shop and oo.outlet_id = p_outlet and oo.status = 'open') then
      raise exception 'rejected: it has open table orders';
    end if;
    if exists (select 1 from preorders po $f$);

-- The tablet asks for a manager before closing a shift over unpaid tables. The server never refuses the close: the cash is already
-- counted, and an offline tablet may not know of a table another one opened. Without a manager who may refund
-- (p.orders_override_by) the owner gets a flag instead.
select app.patch_function_text('public.sync_push_shift(jsonb)'::regprocedure,
$f$  v_base := (p->>'base_version')::integer;$f$,
$f$  v_base := (p->>'base_version')::integer;
  if v_new.closed_at is not null
     and not exists (select 1 from shifts x where x.shop_id = v_shop and x.id = v_new.id and x.closed_at is not null)
     and exists (select 1 from open_orders oo where oo.shop_id = v_shop and oo.status = 'open' and oo.created_at <= v_new.closed_at
                   and oo.outlet_id = coalesce((select x.outlet_id from shifts x where x.shop_id = v_shop and x.id = v_new.id),
                                               nullif(current_setting('app.action_outlet', true), '')::uuid)) then
    if not coalesce(app.staff_can(p ->> 'orders_override_by', 'refund'), false) then
      insert into owner_flags (kind, device_id, record_id, detail)
      values ('shift_open_orders', v_new.device_id, v_new.id, jsonb_build_object('closed_by', v_new.closed_by));
    end if;
    perform app.audit_write(v_shop, 'shift.close_with_open_orders', 'shift', v_new.id, null, null,
      v_new.closed_by, p ->> 'orders_override_by');
  end if;$f$);

-- ---------------------------------------------------------------------------
-- Back office: areas and tables
-- ---------------------------------------------------------------------------
-- {id?, outlet_id, name, sort_order?, active?}
create function bo_save_floor_area(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_outlet uuid;
  v_id text := nullif(p ->> 'id', '');
  v_name text := btrim(coalesce(p ->> 'name', ''));
  v_active boolean := coalesce((p ->> 'active')::boolean, true);
  old floor_areas;
  v_new floor_areas;
begin
  perform require_owner();
  perform app.assert_bo_permission('settings');
  perform app.assert_shop_writable(v_shop);
  if v_name = '' or char_length(v_name) > 40 then
    raise exception 'rejected: bad name';
  end if;
  if v_id is not null then
    select * into old from floor_areas where shop_id = v_shop and id = v_id for update;
    if not found then
      raise exception 'rejected: unknown area';
    end if;
    if not v_active and exists (select 1 from open_orders o join dining_tables t on t.shop_id = o.shop_id and t.id = o.table_id
                                where o.shop_id = v_shop and o.status = 'open' and t.area_id = v_id) then
      raise exception 'rejected: a table there has an open order';
    end if;
    update floor_areas set name = v_name, active = v_active, sort_order = coalesce((p ->> 'sort_order')::integer, old.sort_order)
    where shop_id = v_shop and id = v_id returning * into v_new;
  else
    v_outlet := app.require_outlet(v_shop, p ->> 'outlet_id');
    insert into floor_areas (shop_id, id, outlet_id, name, sort_order, active)
    values (v_shop, gen_random_uuid()::text, v_outlet, v_name, coalesce((p ->> 'sort_order')::integer, 0), v_active)
    returning * into v_new;
  end if;
  perform app.audit_write(v_shop, 'floor_area.save', 'floor_area', v_new.id, to_jsonb(old) - 'shop_id', to_jsonb(v_new) - 'shop_id');
  return to_jsonb(v_new) - 'shop_id';
exception
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$$;

-- {id?, area_id, name, seats?, pos_x?, pos_y?, active?}. The table's outlet is its area's.
create function bo_save_table(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_id text := nullif(p ->> 'id', '');
  v_name text := btrim(coalesce(p ->> 'name', ''));
  v_active boolean := coalesce((p ->> 'active')::boolean, true);
  a floor_areas;
  old dining_tables;
  v_new dining_tables;
begin
  perform require_owner();
  perform app.assert_bo_permission('settings');
  perform app.assert_shop_writable(v_shop);
  if v_name = '' or char_length(v_name) > 20 then
    raise exception 'rejected: bad name';
  end if;
  select * into a from floor_areas where shop_id = v_shop and id = p ->> 'area_id';
  if not found then
    raise exception 'rejected: unknown area';
  end if;
  if v_id is not null then
    select * into old from dining_tables where shop_id = v_shop and id = v_id for update;
    if not found or old.outlet_id <> a.outlet_id then
      raise exception 'rejected: unknown table';
    end if;
    if not v_active and exists (select 1 from open_orders o where o.shop_id = v_shop and o.table_id = v_id and o.status = 'open') then
      raise exception 'rejected: the table has an open order';
    end if;
  end if;
  if v_active and exists (select 1 from dining_tables t where t.shop_id = v_shop and t.outlet_id = a.outlet_id and t.active
                            and lower(t.name) = lower(v_name) and t.id is distinct from v_id) then
    raise exception 'rejected: that name is already used';
  end if;
  insert into dining_tables (shop_id, id, outlet_id, area_id, name, seats, pos_x, pos_y, active)
  values (v_shop, coalesce(v_id, gen_random_uuid()::text), a.outlet_id, a.id, v_name,
          coalesce((p ->> 'seats')::integer, old.seats, 2), coalesce((p ->> 'pos_x')::integer, old.pos_x, 0),
          coalesce((p ->> 'pos_y')::integer, old.pos_y, 0), v_active)
  on conflict (shop_id, id) do update set area_id = excluded.area_id, name = excluded.name, seats = excluded.seats,
    pos_x = excluded.pos_x, pos_y = excluded.pos_y, active = excluded.active
  returning * into v_new;
  perform app.audit_write(v_shop, 'table.save', 'dining_table', v_new.id, to_jsonb(old) - 'shop_id', to_jsonb(v_new) - 'shop_id');
  return to_jsonb(v_new) - 'shop_id';
exception
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$$;

revoke all on function sync_push_order(jsonb), sync_floor(), order_move(jsonb), order_merge(jsonb),
  bo_save_floor_area(jsonb), bo_save_table(jsonb) from public, anon, authenticated;
grant execute on function sync_push_order(jsonb), sync_floor(), order_move(jsonb), order_merge(jsonb),
  bo_save_floor_area(jsonb), bo_save_table(jsonb) to authenticated;
