-- QR table ordering. The first part of the server open to people who are not signed in.
--
-- anon may run exactly three functions: qr_menu, qr_place_order, qr_order_status. They take the table's random token and answer
-- only about that table. No table is readable by anon (nor, for these new ones, by authenticated: the back office reads through
-- bo_qr_overview). They run as their owner, so triggers that trust an owner session (the lapsed-shop write gate) do not protect
-- them: app.qr_resolve checks the subscription itself.
--
-- They answer {ok:false, error:'code'} instead of raising for everything a caller can cause, so that the rate limit's row is
-- not rolled back with the refusal.
--
-- Accepting: a tablet calls qr_decide, which puts the round on the table through sync_push_order, the same function a round
-- keyed in on a tablet arrives by. Anything that hooks that path (kitchen tickets) sees QR rounds too. Auto-accept is done by
-- the first online tablet that sees the order (there is no server-side accept without a device).

create table qr_settings (
  shop_id uuid primary key references shops (id),
  enabled boolean not null default false,
  auto_accept boolean not null default false,
  max_lines integer not null default 20 check (max_lines between 1 and 50),
  max_qty integer not null default 20 check (max_qty between 1 and 100),
  max_pending integer not null default 3 check (max_pending between 1 and 20),
  updated_at timestamptz not null default now()
);

-- One token per table. Replacing it makes every printed code for that table stop working.
create table qr_tables (
  shop_id uuid not null references shops (id),
  table_id text not null,
  token text not null unique check (token ~ '^[0-9a-f]{32}$'),
  enabled boolean not null default true,
  updated_at timestamptz not null default now(),
  primary key (shop_id, table_id),
  foreign key (shop_id, table_id) references dining_tables (shop_id, id)
);

-- Marked sold out on the QR menu, per outlet.
create table qr_sold_out (
  shop_id uuid not null references shops (id),
  outlet_id uuid not null,
  variant_id text not null,
  primary key (shop_id, outlet_id, variant_id),
  foreign key (shop_id, outlet_id) references outlets (shop_id, id),
  foreign key (shop_id, variant_id) references variants (shop_id, id) on delete cascade
);

-- What a customer sent, priced by the server when it arrived. 'expired' is also read off a pending row that is too old.
create table qr_orders (
  shop_id uuid not null references shops (id),
  id text not null,
  outlet_id uuid not null,
  table_id text not null,
  request_id text not null,
  body_hash text not null,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'rejected', 'expired')),
  reason text null check (reason is null or char_length(reason) <= 200),
  customer_name text not null default '',
  lines jsonb not null,
  subtotal_sen bigint not null,
  service_charge_sen bigint not null,
  sst_sen bigint not null,
  total_sen bigint not null,
  created_at timestamptz not null default now(),
  decided_at timestamptz null,
  decided_by text null,
  device_id text null,
  open_order_id text null,
  primary key (shop_id, id),
  unique (shop_id, table_id, request_id),
  foreign key (shop_id, outlet_id) references outlets (shop_id, id),
  foreign key (shop_id, table_id) references dining_tables (shop_id, id)
);
create index qr_orders_pending_idx on qr_orders (shop_id, outlet_id) where status = 'pending';
create index qr_orders_created_idx on qr_orders (shop_id, created_at);
create trigger zz_check_tenant_refs before insert or update on qr_orders
  for each row execute function app.check_tenant_refs('decided_by:staff');

-- Attempts to order, for the rate limit. Only the last hour is kept.
create table qr_attempts (
  shop_id uuid not null references shops (id),
  table_id text not null,
  token_hash text not null,
  at timestamptz not null default now(),
  foreign key (shop_id, table_id) references dining_tables (shop_id, id)
);
create index qr_attempts_idx on qr_attempts (shop_id, table_id, at);

do $do$
declare
  t text;
begin
  foreach t in array array['qr_settings', 'qr_tables', 'qr_sold_out', 'qr_orders', 'qr_attempts'] loop
    execute format('create trigger aa_stamp_shop before insert or update on %I for each row execute function app.stamp_shop()', t);
    execute format('create trigger ab_assert_writable before insert or update or delete on public.%I
                      for each row execute function app.writable_trigger()', t);
    execute format('alter table %I enable row level security', t);
    execute format('revoke all on %I from public, anon, authenticated', t);
  end loop;
end
$do$;

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------
-- 128 bits from two random uuids (gen_random_uuid uses the server's strong random source).
create function app.qr_new_token() returns text
language sql volatile set search_path = pg_catalog, public, pg_temp
as $$ select left(encode(sha256(convert_to(gen_random_uuid()::text || gen_random_uuid()::text, 'UTF8')), 'hex'), 32) $$;

-- Plain text only: control characters (which a receipt printer would obey) and text-direction overrides become spaces.
create function app.plain_text(p text) returns text
language sql immutable set search_path = pg_catalog, public, pg_temp
as $$
  select btrim(regexp_replace(
    regexp_replace(coalesce(p, ''), U&'[\0001-\001F\007F-\009F\200B-\200F\2028-\202E\2066-\2069\FEFF]', ' ', 'g'),
    ' {2,}', ' ', 'g'))
$$;

-- The table a token stands for, or no row. One answer for every reason, so a caller learns nothing about which it was.
create function app.qr_resolve(p_token text)
returns table (shop_id uuid, table_id text, outlet_id uuid, table_name text)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select q.shop_id, t.id, t.outlet_id, t.name
  from qr_tables q
  join qr_settings s on s.shop_id = q.shop_id and s.enabled
  join dining_tables t on t.shop_id = q.shop_id and t.id = q.table_id and t.active
  join floor_areas a on a.shop_id = q.shop_id and a.id = t.area_id and a.active
  join outlets o on o.shop_id = q.shop_id and o.id = t.outlet_id and o.active
  join settings st on st.shop_id = q.shop_id and 'dine_in' = any (st.order_types)
  where p_token ~ '^[0-9a-f]{32}$' and q.token = p_token and q.enabled and app.shop_can_sync(q.shop_id)
$$;

-- The variants a customer may order: active, on an active item of an active category, with a fixed price per unit.
create function app.qr_variants(p_shop uuid)
returns table (variant_id text, item_id text, price_sen integer, item_name text, variant_name text, taxed boolean)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select v.id, i.id, v.price_sen, i.name, v.name, i.sst_applicable
  from variants v
  join items i on i.shop_id = v.shop_id and i.id = v.item_id and i.active
  join categories c on c.shop_id = v.shop_id and c.id = i.category_id and c.active
  where v.shop_id = p_shop and v.active and not v.is_clearance and not v.open_price and v.sold_by = 'unit'
$$;

create function app.qr_status_of(p_status text, p_created timestamptz) returns text
language sql stable set search_path = pg_catalog, public, pg_temp
as $$ select case when p_status = 'pending' and p_created < now() - interval '2 hours' then 'expired' else p_status end $$;

create function app.qr_unavailable() returns jsonb
language sql immutable set search_path = pg_catalog, public, pg_temp
as $$ select jsonb_build_object('ok', false, 'error', 'unavailable') $$;

-- What a customer is told about their own order: no ids.
create function app.qr_order_view(p qr_orders) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select jsonb_build_object(
    'status', app.qr_status_of((p).status, (p).created_at),
    'reason', case when (p).status = 'rejected' then (p).reason end,
    'createdAt', (p).created_at,
    'lines', (select coalesce(jsonb_agg(jsonb_build_object(
                'itemName', l -> 'item_name', 'variantName', l -> 'variant_name', 'qty', l -> 'qty',
                'unitPriceSen', l -> 'unit_price_sen', 'remark', l -> 'note',
                'addons', (select coalesce(jsonb_agg(a -> 'name'), '[]'::jsonb) from jsonb_array_elements(l -> 'addons') a))
                order by n), '[]'::jsonb)
              from jsonb_array_elements((p).lines) with ordinality x(l, n)),
    'subtotalSen', (p).subtotal_sen, 'serviceChargeSen', (p).service_charge_sen,
    'sstSen', (p).sst_sen, 'totalSen', (p).total_sen)
$$;

revoke all on function app.qr_new_token(), app.plain_text(text), app.qr_resolve(text), app.qr_variants(uuid),
  app.qr_status_of(text, timestamptz), app.qr_unavailable(), app.qr_order_view(qr_orders) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Public: the menu, placing an order, the order's status
-- ---------------------------------------------------------------------------
create function qr_menu(p_token text) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  r record;
  st settings;
  q qr_settings;
begin
  select * into r from app.qr_resolve(p_token);
  if not found then
    return app.qr_unavailable();
  end if;
  select * into st from settings where shop_id = r.shop_id;
  select * into q from qr_settings where shop_id = r.shop_id;
  return jsonb_build_object(
    'ok', true,
    'shopName', coalesce(nullif(btrim(st.business_name), ''), ''),
    'tableName', r.table_name,
    'charges', jsonb_build_object(
      'sstBp', case when st.sst_enabled then st.sst_rate_bp else 0 end,
      'serviceChargeBp', case when 'dine_in' = any (st.service_charge_order_types) then st.service_charge_bp else 0 end,
      'sstOnServiceCharge', st.sst_enabled and st.sst_on_service_charge),
    'limits', jsonb_build_object('maxLines', q.max_lines, 'maxQty', q.max_qty, 'maxRemark', 100, 'maxName', 30),
    'categories', coalesce((
      -- The variants are read once and grouped by item: app.qr_variants cannot be inlined, so reading it per item would
      -- run it over the whole catalogue each time.
      with v as materialized (
        select x.item_id, jsonb_agg(jsonb_build_object(
                 'id', x.variant_id, 'name', x.variant_name, 'priceSen', x.price_sen,
                 'soldOut', exists (select 1 from qr_sold_out s where s.shop_id = r.shop_id and s.outlet_id = r.outlet_id
                                      and s.variant_id = x.variant_id))
                 order by x.price_sen, x.variant_id) as variants
        from app.qr_variants(r.shop_id) x group by x.item_id
      )
      select jsonb_agg(jsonb_build_object('name', c.name, 'items', m.items) order by c.sort_order, c.name)
      from categories c
      cross join lateral (
        select jsonb_agg(jsonb_build_object(
                 'name', i.name,
                 'description', i.description,
                 'photo', case when i.photo_url ~ '^https://' then i.photo_url end,
                 'taxed', i.sst_applicable,
                 'minQty', i.min_qty,
                 'maxQty', i.max_qty,
                 'variants', v.variants,
                 'addons', coalesce((select jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'priceSen', a.price_sen)
                                                      order by a.sort_order, a.id)
                                     from item_addons a where a.shop_id = r.shop_id and a.item_id = i.id and a.active), '[]'::jsonb))
                 order by i.sort_order, i.name, i.id) as items
        from items i
        join v on v.item_id = i.id
        where i.shop_id = r.shop_id and i.category_id = c.id
      ) m
      where c.shop_id = r.shop_id and c.active and m.items is not null), '[]'::jsonb));
end
$$;

-- {token, request_id, customer_name?, expected_total_sen?, lines: [{variant_id, qty, addons?: [id], remark?}]}
-- Every price comes from the server. expected_total_sen (what the page showed) can only make the order be refused.
create function qr_place_order(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  c_bad constant jsonb := jsonb_build_object('ok', false, 'error', 'bad_request');
  r record;
  q qr_settings;
  st settings;
  o qr_orders;
  v record;
  e jsonb;
  a jsonb;
  ad record;
  v_req text;
  v_hash text;
  v_token_hash text;
  v_name text := '';
  v_note text;
  v_lines jsonb := '[]'::jsonb;
  v_addons jsonb;
  v_seen text[];
  v_items jsonb := '{}'::jsonb;
  v_qty bigint;
  v_unit bigint;
  v_net bigint;
  v_sub bigint := 0;
  v_sst bigint := 0;
  v_sc bigint := 0;
begin
  if p is null or jsonb_typeof(p) <> 'object' or octet_length(p::text) > 30000 then
    return c_bad;
  end if;
  if jsonb_typeof(p -> 'token') is distinct from 'string' then
    return app.qr_unavailable();
  end if;
  select * into r from app.qr_resolve(p ->> 'token');
  if not found then
    return app.qr_unavailable();
  end if;
  -- One order at a time per table: the limits below cannot be raced past.
  perform pg_advisory_xact_lock(7420030, hashtext(r.shop_id::text || r.table_id));

  v_req := p ->> 'request_id';
  if jsonb_typeof(p -> 'request_id') is distinct from 'string' or v_req !~ '^[A-Za-z0-9-]{16,64}$' then
    return c_bad;
  end if;
  -- A retry gets the order it made the first time; it costs nothing against the limits.
  v_hash := md5((p - 'token' - 'request_id' - 'expected_total_sen')::text);
  select * into o from qr_orders where shop_id = r.shop_id and table_id = r.table_id and request_id = v_req;
  if found then
    if o.body_hash <> v_hash then
      return jsonb_build_object('ok', false, 'error', 'request_reused');
    end if;
    return jsonb_build_object('ok', true, 'order', app.qr_order_view(o));
  end if;

  select * into q from qr_settings where shop_id = r.shop_id;
  -- At most 6 new attempts in 5 minutes per code, and 30 in an hour per table (whatever its code).
  v_token_hash := md5(p ->> 'token');
  delete from qr_attempts where shop_id = r.shop_id and table_id = r.table_id and at < now() - interval '1 hour';
  if (select count(*) from qr_attempts x where x.shop_id = r.shop_id and x.table_id = r.table_id
        and x.token_hash = v_token_hash and x.at > now() - interval '5 minutes') >= 6
     or (select count(*) from qr_attempts x where x.shop_id = r.shop_id and x.table_id = r.table_id) >= 30 then
    return jsonb_build_object('ok', false, 'error', 'too_many');
  end if;
  insert into qr_attempts (shop_id, table_id, token_hash) values (r.shop_id, r.table_id, v_token_hash);

  if exists (select 1 from jsonb_object_keys(p) k
             where k not in ('token', 'request_id', 'customer_name', 'expected_total_sen', 'lines'))
     or jsonb_typeof(p -> 'lines') is distinct from 'array'
     or coalesce(jsonb_typeof(p -> 'customer_name'), 'string') not in ('string', 'null') then
    return c_bad;
  end if;
  if char_length(coalesce(p ->> 'customer_name', '')) > 30 then
    return c_bad;
  end if;
  v_name := app.plain_text(p ->> 'customer_name');
  if jsonb_array_length(p -> 'lines') < 1 or jsonb_array_length(p -> 'lines') > q.max_lines then
    return jsonb_build_object('ok', false, 'error', 'too_many_lines');
  end if;
  if (select count(*) from qr_orders x where x.shop_id = r.shop_id and x.table_id = r.table_id
        and app.qr_status_of(x.status, x.created_at) = 'pending') >= q.max_pending then
    return jsonb_build_object('ok', false, 'error', 'too_many_waiting');
  end if;

  select * into st from settings where shop_id = r.shop_id;
  for e in select value from jsonb_array_elements(p -> 'lines') loop
    if jsonb_typeof(e) <> 'object' then
      return c_bad;
    end if;
    if exists (select 1 from jsonb_object_keys(e) k where k not in ('variant_id', 'qty', 'addons', 'remark'))
       or jsonb_typeof(e -> 'variant_id') is distinct from 'string'
       or coalesce(jsonb_typeof(e -> 'remark'), 'string') not in ('string', 'null')
       or coalesce(jsonb_typeof(e -> 'addons'), 'array') <> 'array' then
      return c_bad;
    end if;
    if char_length(coalesce(e ->> 'remark', '')) > 100 then
      return c_bad;
    end if;
    v_qty := app.int_or_zero(e -> 'qty');
    if v_qty < 1 or v_qty > q.max_qty then
      return jsonb_build_object('ok', false, 'error', 'bad_quantity');
    end if;
    select * into v from app.qr_variants(r.shop_id) x where x.variant_id = e ->> 'variant_id';
    if not found then
      return jsonb_build_object('ok', false, 'error', 'item_unavailable');
    end if;
    if exists (select 1 from qr_sold_out s where s.shop_id = r.shop_id and s.outlet_id = r.outlet_id and s.variant_id = v.variant_id) then
      return jsonb_build_object('ok', false, 'error', 'sold_out');
    end if;

    v_unit := v.price_sen;
    v_addons := '[]'::jsonb;
    v_seen := '{}';
    if jsonb_array_length(coalesce(nullif(e -> 'addons', 'null'), '[]')) > 20 then
      return c_bad;
    end if;
    for a in select value from jsonb_array_elements(coalesce(nullif(e -> 'addons', 'null'), '[]')) loop
      if jsonb_typeof(a) <> 'string' or (a #>> '{}') = any (v_seen) then
        return c_bad;
      end if;
      v_seen := v_seen || (a #>> '{}');
      select x.id, x.name, x.price_sen into ad from item_addons x
       where x.shop_id = r.shop_id and x.item_id = v.item_id and x.active and x.id = a #>> '{}';
      if not found then
        return jsonb_build_object('ok', false, 'error', 'item_unavailable');
      end if;
      v_unit := v_unit + ad.price_sen;
      v_addons := v_addons || jsonb_build_object('addonId', ad.id, 'name', ad.name, 'priceSen', ad.price_sen);
    end loop;
    if v_unit > 100000000 then
      return c_bad;
    end if;

    v_note := app.plain_text(e ->> 'remark');
    v_net := v_unit * v_qty;
    v_sub := v_sub + v_net;
    if st.sst_enabled and v.taxed then
      v_sst := v_sst + (v_net * st.sst_rate_bp + 5000) / 10000;
    end if;
    v_items := v_items || jsonb_build_object(v.item_id, coalesce((v_items ->> v.item_id)::bigint, 0) + v_qty);
    v_lines := v_lines || jsonb_build_object('variant_id', v.variant_id, 'item_name', v.item_name, 'variant_name', v.variant_name,
      'qty', v_qty, 'unit_price_sen', v_unit, 'addons', v_addons, 'note', v_note);
  end loop;

  if exists (select 1 from jsonb_each_text(v_items) t
             join items i on i.shop_id = r.shop_id and i.id = t.key
             where t.value::bigint < coalesce(i.min_qty, 1) or t.value::bigint > coalesce(i.max_qty, 1000000)) then
    return jsonb_build_object('ok', false, 'error', 'item_quantity');
  end if;

  -- The same rounding as src/domain (percentOf, serviceChargeFor): half up, per line for SST, once for the charge.
  if 'dine_in' = any (st.service_charge_order_types) then
    v_sc := (v_sub * st.service_charge_bp + 5000) / 10000;
    if st.sst_enabled and st.sst_on_service_charge then
      v_sst := v_sst + (v_sc * st.sst_rate_bp + 5000) / 10000;
    end if;
  end if;
  if p ? 'expected_total_sen' and app.int_or_zero(p -> 'expected_total_sen') <> v_sub + v_sc + v_sst then
    return jsonb_build_object('ok', false, 'error', 'prices_changed');
  end if;

  insert into qr_orders (shop_id, id, outlet_id, table_id, request_id, body_hash, customer_name, lines,
                         subtotal_sen, service_charge_sen, sst_sen, total_sen)
  values (r.shop_id, gen_random_uuid()::text, r.outlet_id, r.table_id, v_req, v_hash, v_name, v_lines,
          v_sub, v_sc, v_sst, v_sub + v_sc + v_sst)
  returning * into o;
  return jsonb_build_object('ok', true, 'order', app.qr_order_view(o));
end
$$;

create function qr_order_status(p_token text, p_request_id text) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  r record;
  o qr_orders;
begin
  select * into r from app.qr_resolve(p_token);
  if not found then
    return app.qr_unavailable();
  end if;
  select * into o from qr_orders where shop_id = r.shop_id and table_id = r.table_id and request_id = p_request_id;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  return jsonb_build_object('ok', true, 'order', app.qr_order_view(o));
end
$$;

-- ---------------------------------------------------------------------------
-- Tablet: the pending orders of its outlet (also sent with every sync_pull), accept and reject
-- ---------------------------------------------------------------------------
create function app.qr_pending(p_shop uuid, p_outlet uuid) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select jsonb_build_object(
    'enabled', s.enabled, 'autoAccept', s.auto_accept,
    'orders', case when not s.enabled then '[]'::jsonb else coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', o.id, 'tableId', o.table_id, 'tableName', t.name, 'customerName', o.customer_name,
               'totalSen', o.total_sen, 'createdAt', o.created_at,
               'lines', (select jsonb_agg(jsonb_build_object(
                                  'itemName', l -> 'item_name', 'variantName', l -> 'variant_name', 'qty', l -> 'qty',
                                  'unitPriceSen', l -> 'unit_price_sen', 'note', l -> 'note',
                                  'addons', (select coalesce(jsonb_agg(a -> 'name'), '[]'::jsonb) from jsonb_array_elements(l -> 'addons') a))
                                  order by n)
                         from jsonb_array_elements(o.lines) with ordinality x(l, n)))
               order by o.created_at, o.id)
      from qr_orders o join dining_tables t on t.shop_id = o.shop_id and t.id = o.table_id
      where o.shop_id = p_shop and o.outlet_id = p_outlet and o.status = 'pending'
        and app.qr_status_of(o.status, o.created_at) = 'pending'), '[]'::jsonb) end)
  from (select coalesce((select q.enabled from qr_settings q where q.shop_id = p_shop), false) as enabled,
               coalesce((select q.auto_accept from qr_settings q where q.shop_id = p_shop), false) as auto_accept) s
$$;
revoke all on function app.qr_pending(uuid, uuid) from public, anon, authenticated;

create function sync_qr_orders() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_dev text;
begin
  v_dev := require_device();
  return app.qr_pending(v_shop, app.device_outlet(v_shop, v_dev));
end
$$;

-- Only shops with QR ordering on get the extra key.
select app.patch_function_text('public.sync_pull(bigint,integer)'::regprocedure,
$f$v_result := jsonb_build_object('changes', v_changes, 'cursor', v_cursor, 'hasMore', v_has_more, 'outlet', v_outlet);$f$,
$f$v_result := jsonb_build_object('changes', v_changes, 'cursor', v_cursor, 'hasMore', v_has_more, 'outlet', v_outlet);
  if exists (select 1 from qr_settings q where q.shop_id = v_shop and q.enabled) then
    v_result := v_result || jsonb_build_object('qr', app.qr_pending(v_shop, cur.outlet_id));
  end if;$f$);

-- {id, accept, reason?, staff_id}. Answers {status: 'accepted' | 'rejected' | 'expired'}: what the order is now.
create function qr_decide(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_dev text;
  o qr_orders;
  v_accept boolean;
  v_staff text := coalesce(p ->> 'staff_id', '');
  v_reason text := left(app.plain_text(p ->> 'reason'), 200);
  v_order text;
  v_action uuid;
  v_now timestamptz := now();
  v_lines jsonb;
begin
  v_dev := require_device();
  if not app.shop_can_sync(v_shop) then
    raise exception 'sync_suspended: the subscription has lapsed' using errcode = 'PT402';
  end if;
  if jsonb_typeof(p -> 'accept') is distinct from 'boolean' then
    raise exception 'rejected: bad payload';
  end if;
  v_accept := (p ->> 'accept')::boolean;
  select * into o from qr_orders where shop_id = v_shop and id = p ->> 'id' for update;
  if not found or o.outlet_id is distinct from app.device_outlet(v_shop, v_dev) then
    raise exception 'rejected: unknown order';
  end if;
  if app.staff_known(v_staff) and not app.staff_can(v_staff, 'sell') then
    raise exception 'rejected: no permission (sell)';
  end if;
  if o.status <> 'pending' then
    return jsonb_build_object('status', o.status);
  end if;
  if app.qr_status_of(o.status, o.created_at) = 'expired' then
    update qr_orders set status = 'expired', decided_at = v_now where shop_id = v_shop and id = o.id;
    return jsonb_build_object('status', 'expired');
  end if;
  if not exists (select 1 from staff s where s.shop_id = v_shop and s.id = v_staff) then
    v_staff := '';
  end if;

  if not v_accept then
    if v_reason = '' then
      raise exception 'rejected: a reason is needed';
    end if;
    update qr_orders set status = 'rejected', reason = v_reason, decided_at = v_now, decided_by = nullif(v_staff, ''),
                         device_id = v_dev
     where shop_id = v_shop and id = o.id;
    perform app.audit_write(v_shop, 'qr.reject', 'qr_order', o.id, null,
      jsonb_build_object('table_id', o.table_id, 'reason', v_reason), nullif(v_staff, ''));
    return jsonb_build_object('status', 'rejected');
  end if;

  if not exists (select 1 from dining_tables t where t.shop_id = v_shop and t.id = o.table_id and t.active) then
    raise exception 'rejected: unknown table';
  end if;
  -- Two tablets accepting two orders of one free table must not open two orders.
  perform pg_advisory_xact_lock(7420031, hashtext(v_shop::text || o.table_id));
  select oo.id into v_order from open_orders oo
   where oo.shop_id = v_shop and oo.table_id = o.table_id and oo.status = 'open' order by oo.created_at, oo.id limit 1;
  v_order := coalesce(v_order, 'qr-' || o.id);
  select jsonb_agg(l || jsonb_build_object('id', 'qr-' || o.id || '-' || n, 'device_id', v_dev, 'staff_id', v_staff,
                                           'added_at', v_now) order by n)
    into v_lines from jsonb_array_elements(o.lines) with ordinality x(l, n);
  v_action := md5('qr:' || v_shop::text || ':' || o.id)::uuid;
  perform sync_push_order(jsonb_build_object(
    'action_id', v_action,
    'order', jsonb_build_object('device_id', v_dev, 'id', v_order, 'table_id', o.table_id, 'opened_by', v_staff, 'created_at', v_now),
    'lines', v_lines,
    'voids', '[]'::jsonb));
  update qr_orders set status = 'accepted', decided_at = v_now, decided_by = nullif(v_staff, ''), device_id = v_dev,
                       open_order_id = v_order
   where shop_id = v_shop and id = o.id;
  perform app.audit_write(v_shop, 'qr.accept', 'qr_order', o.id, null,
    jsonb_build_object('table_id', o.table_id, 'order_id', v_order, 'total_sen', o.total_sen), nullif(v_staff, ''));
  return jsonb_build_object('status', 'accepted');
end
$$;

-- ---------------------------------------------------------------------------
-- Back office
-- ---------------------------------------------------------------------------
-- {outlet_id?}. Gives every active table of the outlet a code if it has none (only while the shop can write).
create function bo_qr_overview(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_outlet uuid;
begin
  perform require_owner();
  perform app.assert_bo_permission('settings');
  v_outlet := app.require_outlet(v_shop, p ->> 'outlet_id');
  if app.shop_can_sync(v_shop) then
    insert into qr_tables (shop_id, table_id, token)
    select v_shop, t.id, app.qr_new_token() from dining_tables t
     where t.shop_id = v_shop and t.outlet_id = v_outlet and t.active
    on conflict (shop_id, table_id) do nothing;
  end if;
  return jsonb_build_object(
    'settings', coalesce((select to_jsonb(q) - 'shop_id' - 'updated_at' from qr_settings q where q.shop_id = v_shop),
                         jsonb_build_object('enabled', false, 'auto_accept', false, 'max_lines', 20, 'max_qty', 20, 'max_pending', 3)),
    'dineIn', coalesce((select 'dine_in' = any (s.order_types) from settings s where s.shop_id = v_shop), false),
    'tables', coalesce((
      select jsonb_agg(jsonb_build_object('tableId', t.id, 'name', t.name, 'area', a.name, 'token', q.token, 'enabled', q.enabled)
                       order by a.sort_order, a.name, t.name, t.id)
      from dining_tables t
      join floor_areas a on a.shop_id = v_shop and a.id = t.area_id and a.active
      join qr_tables q on q.shop_id = v_shop and q.table_id = t.id
      where t.shop_id = v_shop and t.outlet_id = v_outlet and t.active), '[]'::jsonb),
    'items', coalesce((
      select jsonb_agg(jsonb_build_object('variantId', v.variant_id, 'itemName', v.item_name, 'variantName', v.variant_name,
                         'soldOut', exists (select 1 from qr_sold_out s where s.shop_id = v_shop and s.outlet_id = v_outlet
                                              and s.variant_id = v.variant_id))
                       order by v.item_name, v.price_sen, v.variant_id)
      from app.qr_variants(v_shop) v), '[]'::jsonb),
    'orders', coalesce((
      select jsonb_agg(jsonb_build_object('id', o.id, 'tableName', t.name, 'customerName', o.customer_name,
                         'status', app.qr_status_of(o.status, o.created_at), 'reason', o.reason, 'totalSen', o.total_sen,
                         'createdAt', o.created_at,
                         'items', (select string_agg((l ->> 'qty') || ' x ' || (l ->> 'item_name'), ', ' order by n)
                                   from jsonb_array_elements(o.lines) with ordinality x(l, n)))
                       order by o.created_at desc, o.id)
      from (select * from qr_orders where shop_id = v_shop and outlet_id = v_outlet order by created_at desc, id limit 100) o
      join dining_tables t on t.shop_id = v_shop and t.id = o.table_id), '[]'::jsonb));
end
$$;

-- {enabled, auto_accept, max_lines, max_qty, max_pending}
create function bo_qr_save_settings(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  old qr_settings;
  v_new qr_settings;
begin
  perform require_owner();
  perform app.assert_bo_permission('settings');
  perform app.assert_shop_writable(v_shop);
  if (p ->> 'enabled')::boolean
     and not exists (select 1 from settings s where s.shop_id = v_shop and 'dine_in' = any (s.order_types)) then
    raise exception 'rejected: dine in is off';
  end if;
  select * into old from qr_settings where shop_id = v_shop;
  insert into qr_settings (shop_id, enabled, auto_accept, max_lines, max_qty, max_pending)
  values (v_shop, (p ->> 'enabled')::boolean, (p ->> 'auto_accept')::boolean, (p ->> 'max_lines')::integer,
          (p ->> 'max_qty')::integer, (p ->> 'max_pending')::integer)
  on conflict (shop_id) do update set enabled = excluded.enabled, auto_accept = excluded.auto_accept,
    max_lines = excluded.max_lines, max_qty = excluded.max_qty, max_pending = excluded.max_pending, updated_at = now()
  returning * into v_new;
  perform app.audit_write(v_shop, 'qr.settings', 'qr_settings', v_shop::text, to_jsonb(old) - 'shop_id', to_jsonb(v_new) - 'shop_id');
  return to_jsonb(v_new) - 'shop_id';
exception
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$$;

-- {table_id, action: 'replace' | 'enable' | 'disable'}. The audit row never holds a code.
create function bo_qr_table(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_action text := p ->> 'action';
begin
  perform require_owner();
  perform app.assert_bo_permission('settings');
  perform app.assert_shop_writable(v_shop);
  if v_action is null or v_action not in ('replace', 'enable', 'disable') then
    raise exception 'rejected: bad payload';
  end if;
  update qr_tables set
    token = case when v_action = 'replace' then app.qr_new_token() else token end,
    enabled = case v_action when 'enable' then true when 'disable' then false else enabled end,
    updated_at = now()
  where shop_id = v_shop and table_id = p ->> 'table_id';
  if not found then
    raise exception 'rejected: unknown table';
  end if;
  perform app.audit_write(v_shop, 'qr.table_' || v_action, 'dining_table', p ->> 'table_id', null, null);
  return jsonb_build_object('status', 'ok');
end
$$;

-- {outlet_id?, variant_id, sold_out}
create function bo_qr_sold_out(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_outlet uuid;
begin
  perform require_owner();
  perform app.assert_bo_permission('settings');
  perform app.assert_shop_writable(v_shop);
  v_outlet := app.require_outlet(v_shop, p ->> 'outlet_id');
  if not exists (select 1 from variants v where v.shop_id = v_shop and v.id = p ->> 'variant_id') then
    raise exception 'rejected: unknown item';
  end if;
  if (p ->> 'sold_out')::boolean then
    insert into qr_sold_out (shop_id, outlet_id, variant_id) values (v_shop, v_outlet, p ->> 'variant_id')
    on conflict do nothing;
  else
    delete from qr_sold_out where shop_id = v_shop and outlet_id = v_outlet and variant_id = p ->> 'variant_id';
  end if;
  perform app.audit_write(v_shop, 'qr.sold_out', 'variant', p ->> 'variant_id', null,
    jsonb_build_object('outlet_id', v_outlet, 'sold_out', (p ->> 'sold_out')::boolean));
  return jsonb_build_object('status', 'ok');
end
$$;

revoke all on function qr_menu(text), qr_place_order(jsonb), qr_order_status(text, text), sync_qr_orders(), qr_decide(jsonb),
  bo_qr_overview(jsonb), bo_qr_save_settings(jsonb), bo_qr_table(jsonb), bo_qr_sold_out(jsonb) from public, anon, authenticated;
grant execute on function qr_menu(text), qr_place_order(jsonb), qr_order_status(text, text) to anon;
grant execute on function sync_qr_orders(), qr_decide(jsonb), bo_qr_overview(jsonb), bo_qr_save_settings(jsonb),
  bo_qr_table(jsonb), bo_qr_sold_out(jsonb) to authenticated;

select app.apply_permission_gates();
