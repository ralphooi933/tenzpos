-- The stock view and the back-office RPCs for ingredients and recipes.
--
-- Permissions (every RPC: require_owner(), then the permission, then every read and write filtered by the active shop):
--   catalog  : ingredient definitions (name, unit, cost, switch off, delete), recipes, "set the item's cost from the recipe"
--   stock    : ingredient stock entries (stock-in, disposal, adjustment) and reading the stock levels
--   reports  : the ingredient usage report
-- Purchase orders with ingredient lines keep `purchasing` (20261210400300). A tablet is never a caller.

-- ---------------------------------------------------------------------------
-- Stock per outlet: the same sum of the ledger, one row per ingredient and outlet (an outlet that is switched off shows only
-- if it holds ingredient movements).
-- ---------------------------------------------------------------------------
create view ingredient_levels_by_outlet with (security_invoker = true) as
select
  o.id as outlet_id,
  o.name as outlet_name,
  i.id as ingredient_id,
  i.name,
  i.code,
  i.base_unit,
  i.active,
  coalesce(m.on_hand, 0)::integer as on_hand,
  i.low_stock_threshold,
  coalesce(m.on_hand, 0) <= i.low_stock_threshold as low,
  i.shop_id
from ingredients i
join outlets o on o.shop_id = i.shop_id
left join (
  select shop_id, outlet_id, ingredient_id, sum(qty) as on_hand from ingredient_movements group by shop_id, outlet_id, ingredient_id
) m on m.shop_id = i.shop_id and m.outlet_id = o.id and m.ingredient_id = i.id
where o.active or m.ingredient_id is not null
order by i.name, i.id, o.sort_order, o.name;
revoke all on ingredient_levels_by_outlet from public, anon, authenticated;
grant select on ingredient_levels_by_outlet to authenticated;

-- ---------------------------------------------------------------------------
-- The cost of one piece (or one kg / 100 g of a weighed variant) from its recipe, in sen, rounded half up ONCE at the end:
-- sum over lines of qty x cost of a purchase unit / size of a purchase unit, divided by the yield (times grams per price unit for a
-- weighed variant). No per-gram or per-line rounding happens before that. Null when there is no recipe.
-- ---------------------------------------------------------------------------
create function app.recipe_unit_cost_sen(p_shop uuid, p_variant text) returns integer
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select round(
           sum(l.qty::numeric * i.cost_per_purchase_unit_sen / i.purchase_unit_size)
           * (case v.sold_by when 'kg' then 1000 when '100g' then 100 else 1 end) / r.yield_qty)::integer
    from recipes r
    join variants v on v.shop_id = r.shop_id and v.id = r.variant_id
    join recipe_lines l on l.shop_id = r.shop_id and l.recipe_id = r.id
    join ingredients i on i.shop_id = l.shop_id and i.id = l.ingredient_id
   where r.shop_id = p_shop and r.variant_id = p_variant
   group by r.yield_qty, v.sold_by
$$;
revoke all on function app.recipe_unit_cost_sen(uuid, text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Ingredients
-- ---------------------------------------------------------------------------
-- p: { id? (edit), name, code?, base_unit (create only), low_stock_threshold?, purchase_unit_name?, purchase_unit_size?,
--      cost_per_purchase_unit_sen?, active? }
create function bo_ingredient_save(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_id uuid;
  v_old ingredients;
  v_name text;
  v_code text;
  v_unit text;
  v_low integer;
  v_pname text;
  v_psize integer;
  v_cost integer;
  v_active boolean;
begin
  perform require_owner();
  perform app.assert_bo_permission('catalog');
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  v_id := app.po_uuid(p, 'id');
  v_name := app.po_text(p, 'name', 120, true);
  if v_id is not null then
    select * into v_old from ingredients where shop_id = v_shop and id = v_id for update;
    if v_old.id is null then
      raise exception 'rejected: unknown ingredient';
    end if;
  end if;
  v_code := case when p ? 'code' then app.po_text(p, 'code', 40) else coalesce(v_old.code, '') end;
  v_unit := coalesce(nullif(btrim(p ->> 'base_unit'), ''), v_old.base_unit);
  if v_unit is null or v_unit not in ('g', 'ml', 'piece') then
    raise exception 'rejected: unit must be g, ml or piece';
  end if;
  v_low := app.po_int(p, 'low_stock_threshold', 0, 1000000000, coalesce(v_old.low_stock_threshold, 0));
  v_pname := case when p ? 'purchase_unit_name' then app.po_text(p, 'purchase_unit_name', 60) else coalesce(v_old.purchase_unit_name, '') end;
  v_psize := app.po_int(p, 'purchase_unit_size', 1, 100000000, coalesce(v_old.purchase_unit_size, 1));
  v_cost := app.po_int(p, 'cost_per_purchase_unit_sen', 0, 100000000, coalesce(v_old.cost_per_purchase_unit_sen, 0));
  if p -> 'active' is not null and jsonb_typeof(p -> 'active') not in ('boolean', 'null') then
    raise exception 'rejected: bad payload';
  end if;
  v_active := coalesce((p ->> 'active')::boolean, v_old.active, true);
  begin
    if v_old.id is not null then
      update ingredients set name = v_name, code = v_code, base_unit = v_unit, low_stock_threshold = v_low, purchase_unit_name = v_pname,
                             purchase_unit_size = v_psize, cost_per_purchase_unit_sen = v_cost, active = v_active, updated_at = now()
       where shop_id = v_shop and id = v_id;
    else
      insert into ingredients (shop_id, name, code, base_unit, low_stock_threshold, purchase_unit_name, purchase_unit_size,
                               cost_per_purchase_unit_sen, active)
      values (v_shop, v_name, v_code, v_unit, v_low, v_pname, v_psize, v_cost, v_active)
      returning id into v_id;
    end if;
  exception
    when unique_violation then
      raise exception 'rejected: an ingredient with that name or code already exists';
  end;
  return jsonb_build_object('id', v_id, 'active', v_active);
end
$$;

-- An ingredient nothing ever used can be deleted; one with history is switched off instead.
create function bo_ingredient_delete(p_id uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
begin
  perform require_owner();
  perform app.assert_bo_permission('catalog');
  perform 1 from ingredients where shop_id = v_shop and id = p_id for update;
  if not found then
    raise exception 'rejected: unknown ingredient';
  end if;
  if exists (select 1 from ingredient_movements where shop_id = v_shop and ingredient_id = p_id)
     or exists (select 1 from recipe_lines where shop_id = v_shop and ingredient_id = p_id)
     or exists (select 1 from ingredient_use_carry where shop_id = v_shop and ingredient_id = p_id) then
    raise exception 'rejected: this ingredient has been used; switch it off instead';
  end if;
  delete from ingredients where shop_id = v_shop and id = p_id;
end
$$;

-- ---------------------------------------------------------------------------
-- Manual ingredient stock: stock-in, disposal, adjustment. One outlet, whole base units, every entry audited.
-- p: { request_id, ingredient_id, outlet_id, kind: 'stock_in' | 'disposal' | 'adjustment',
--      qty (base units: a positive amount for stock_in and disposal, signed and not zero for adjustment)
--        or purchase_qty (stock_in only: whole purchase units, times the ingredient's purchase unit size),
--      unit_cost_sen? (stock_in: per purchase unit, default the ingredient's cost), supplier_name?, reason?, expected_on_hand? }
-- A repeated request_id changes nothing and answers { status: 'duplicate' }.
-- ---------------------------------------------------------------------------
create function bo_ingredient_move(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_outlet uuid;
  v_ing ingredients;
  v_kind text;
  v_req text;
  v_reason text;
  v_supplier text;
  v_qty bigint;
  v_pq integer;
  v_cost integer;
  v_on_hand bigint;
  v_type text;
  v_id uuid;
  v_old ingredient_movements;
begin
  perform require_owner();
  perform app.assert_bo_permission('stock');
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  v_req := app.po_text(p, 'request_id', 80, true);
  v_kind := app.po_text(p, 'kind', 20, true);
  v_reason := app.po_text(p, 'reason', 300);
  v_supplier := app.po_text(p, 'supplier_name', 120);
  if v_kind not in ('stock_in', 'disposal', 'adjustment') then
    raise exception 'rejected: bad payload';
  end if;
  v_outlet := app.require_outlet(v_shop, p ->> 'outlet_id');
  select * into v_ing from ingredients where shop_id = v_shop and id = app.po_uuid(p, 'ingredient_id') for update;
  if v_ing.id is null then
    raise exception 'rejected: unknown ingredient';
  end if;
  -- A retry answers with what it did the first time.
  select * into v_old from ingredient_movements where shop_id = v_shop and request_id = v_req;
  if found then
    if v_old.ingredient_id <> v_ing.id or v_old.outlet_id <> v_outlet then
      raise exception 'rejected: request id reused';
    end if;
    return jsonb_build_object('status', 'duplicate', 'id', v_old.id,
      'onHand', (select coalesce(sum(qty), 0) from ingredient_movements where shop_id = v_shop and outlet_id = v_outlet and ingredient_id = v_ing.id));
  end if;

  if v_kind = 'stock_in' then
    if not v_ing.active then
      raise exception 'rejected: % is switched off', v_ing.name;
    end if;
    if p ? 'purchase_qty' and jsonb_typeof(p -> 'purchase_qty') <> 'null' then
      if p ? 'qty' and jsonb_typeof(p -> 'qty') <> 'null' then
        raise exception 'rejected: give the quantity or the purchase units, not both';
      end if;
      v_pq := app.po_int(p, 'purchase_qty', 1, 1000000);
      v_qty := v_pq::bigint * v_ing.purchase_unit_size;
    else
      v_qty := app.po_int(p, 'qty', 1, 1000000000);
    end if;
    if v_qty > 1000000000 then
      raise exception 'rejected: that is too much for one entry';
    end if;
    v_cost := app.po_int(p, 'unit_cost_sen', 0, 100000000, v_ing.cost_per_purchase_unit_sen);
    v_type := 'supplier_in';
  elsif v_kind = 'disposal' then
    v_qty := -app.po_int(p, 'qty', 1, 1000000000);
    v_type := 'disposal';
  else
    v_qty := app.po_int(p, 'qty', -1000000000, 1000000000);
    if v_qty = 0 then
      raise exception 'rejected: bad quantity';
    end if;
    v_type := 'adjustment';
  end if;
  if v_kind in ('disposal', 'adjustment') and v_reason = '' then
    raise exception 'rejected: reason required';
  end if;

  select coalesce(sum(qty), 0) into v_on_hand from ingredient_movements where shop_id = v_shop and outlet_id = v_outlet and ingredient_id = v_ing.id;
  if p ? 'expected_on_hand' and jsonb_typeof(p -> 'expected_on_hand') = 'number'
     and (p ->> 'expected_on_hand')::bigint <> v_on_hand then
    raise exception 'rejected: stock changed';
  end if;
  if abs(v_on_hand + v_qty) > 2000000000 then
    raise exception 'rejected: that is too much for one entry';
  end if;

  insert into ingredient_movements (shop_id, outlet_id, ingredient_id, type, qty, purchase_qty, purchase_unit_cost_sen, pack_size,
                                    reason, supplier_name, request_id, created_by, created_by_label, ref)
  values (v_shop, v_outlet, v_ing.id, v_type, v_qty::integer, v_pq, case when v_kind = 'stock_in' then v_cost end,
          case when v_kind = 'stock_in' then v_ing.purchase_unit_size end,
          v_reason, nullif(v_supplier, ''), v_req, auth.uid(), app.user_label(), 'manual')
  returning id into v_id;

  perform app.audit_write(v_shop, 'ingredient.' || v_kind, 'ingredient', v_ing.id::text,
    jsonb_build_object('on_hand', v_on_hand),
    jsonb_build_object('ingredient', v_ing.name, 'qty', v_qty, 'unit', v_ing.base_unit, 'on_hand', v_on_hand + v_qty, 'outlet', v_outlet,
                       'reason', v_reason));
  return jsonb_build_object('status', 'ok', 'id', v_id, 'onHand', v_on_hand + v_qty);
end
$$;

-- ---------------------------------------------------------------------------
-- Recipes
-- ---------------------------------------------------------------------------
-- The recipe of a variant as one JSON value (used for the audit trail and for "nothing changed").
create function app.recipe_json(p_shop uuid, p_variant text) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select jsonb_build_object('yield', r.yield_qty, 'mode', r.use_mode, 'note', r.note,
    'lines', coalesce((select jsonb_agg(jsonb_build_object('ingredient', i.name, 'ingredient_id', l.ingredient_id, 'qty', l.qty, 'unit', i.base_unit)
                                        order by i.name, l.ingredient_id)
                         from recipe_lines l join ingredients i on i.shop_id = l.shop_id and i.id = l.ingredient_id
                        where l.shop_id = r.shop_id and l.recipe_id = r.id), '[]'::jsonb))
    from recipes r where r.shop_id = p_shop and r.variant_id = p_variant
$$;
revoke all on function app.recipe_json(uuid, text) from public, anon, authenticated;

-- p: { variant_id, yield_qty, use_mode: 'when_baked' | 'when_sold', note?, base_version?, lines: [{ ingredient_id, qty }] }
-- Creates the variant's recipe or replaces it whole. Saving what is already there changes nothing.
create function bo_recipe_save(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_variant variants;
  v_item text;
  v_yield integer;
  v_mode text;
  v_note text;
  v_lines jsonb;
  l jsonb;
  v_i integer;
  v_old recipes;
  v_rid uuid;
  v_ing ingredients;
  v_seen uuid[] := '{}';
  v_before jsonb;
  v_after jsonb;
  v_ver integer;
  v_new boolean;
begin
  perform require_owner();
  perform app.assert_bo_permission('catalog');
  if jsonb_typeof(p) is distinct from 'object' or jsonb_typeof(p -> 'variant_id') is distinct from 'string' then
    raise exception 'rejected: bad payload';
  end if;
  v_yield := app.po_int(p, 'yield_qty', 1, 100000000);
  v_mode := app.po_text(p, 'use_mode', 20, true);
  v_note := app.po_text(p, 'note', 500);
  if v_mode not in ('when_baked', 'when_sold') then
    raise exception 'rejected: choose when the ingredients are used';
  end if;
  v_lines := p -> 'lines';
  if jsonb_typeof(v_lines) is distinct from 'array' or jsonb_array_length(v_lines) < 1 then
    raise exception 'rejected: add at least one ingredient';
  end if;
  if jsonb_array_length(v_lines) > 60 then
    raise exception 'rejected: at most 60 ingredients in one recipe';
  end if;
  -- One recipe change at a time per variant.
  select * into v_variant from variants where shop_id = v_shop and id = p ->> 'variant_id' for update;
  if v_variant.id is null then
    raise exception 'rejected: unknown item';
  end if;
  select i.name into v_item from items i where i.shop_id = v_shop and i.id = v_variant.item_id;
  select * into v_old from recipes where shop_id = v_shop and variant_id = v_variant.id for update;
  v_new := v_old.id is null;
  if not v_new and p -> 'base_version' is not null and jsonb_typeof(p -> 'base_version') <> 'null'
     and app.po_int(p, 'base_version', 1, 1000000000) <> v_old.version then
    raise exception 'rejected: this recipe was changed by someone else; reload it';
  end if;
  v_before := case when v_new then null else app.recipe_json(v_shop, v_variant.id) end;

  -- Check every line before writing anything.
  for v_i in 0 .. jsonb_array_length(v_lines) - 1 loop
    l := v_lines -> v_i;
    if jsonb_typeof(l) is distinct from 'object' then
      raise exception 'rejected: bad payload';
    end if;
    perform app.po_int(l, 'qty', 1, 100000000);
    select * into v_ing from ingredients where shop_id = v_shop and id = app.po_uuid(l, 'ingredient_id');
    if v_ing.id is null then
      raise exception 'rejected: unknown ingredient on line %', v_i + 1;
    end if;
    if v_ing.id = any (v_seen) then
      raise exception 'rejected: % is in the recipe twice', v_ing.name;
    end if;
    v_seen := v_seen || v_ing.id;
    if not v_ing.active and not exists (
         select 1 from recipe_lines rl where rl.shop_id = v_shop and rl.recipe_id = v_old.id and rl.ingredient_id = v_ing.id) then
      raise exception 'rejected: % is switched off', v_ing.name;
    end if;
  end loop;

  if v_new then
    insert into recipes (shop_id, variant_id, yield_qty, use_mode, note) values (v_shop, v_variant.id, v_yield, v_mode, v_note)
    returning id, version into v_rid, v_ver;
  else
    v_rid := v_old.id;
    v_ver := v_old.version;
    delete from recipe_lines where shop_id = v_shop and recipe_id = v_rid;
  end if;
  for v_i in 0 .. jsonb_array_length(v_lines) - 1 loop
    l := v_lines -> v_i;
    insert into recipe_lines (shop_id, recipe_id, ingredient_id, qty)
    values (v_shop, v_rid, (l ->> 'ingredient_id')::uuid, (l ->> 'qty')::integer);
  end loop;
  if not v_new then
    update recipes set yield_qty = v_yield, use_mode = v_mode, note = v_note, updated_at = now() where shop_id = v_shop and id = v_rid;
  end if;
  v_after := app.recipe_json(v_shop, v_variant.id);
  if not v_new and v_after is not distinct from v_before and v_note = v_old.note then
    return jsonb_build_object('id', v_rid, 'version', v_ver, 'unchanged', true);
  end if;
  if not v_new then
    -- A new version starts the rounding remainders again (they only mean something for one set of figures).
    v_ver := v_ver + 1;
    update recipes set version = v_ver where shop_id = v_shop and id = v_rid;
  end if;
  update variants set made_to_order = (v_mode = 'when_sold'), updated_at = now()
   where shop_id = v_shop and id = v_variant.id and made_to_order is distinct from (v_mode = 'when_sold');
  perform app.audit_write(v_shop, case when v_new then 'recipe.create' else 'recipe.update' end, 'recipe', v_variant.id,
    v_before, jsonb_build_object('item', v_item || ' - ' || v_variant.name) || v_after);
  return jsonb_build_object('id', v_rid, 'version', v_ver, 'unchanged', false);
end
$$;

create function bo_recipe_delete(p_variant text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_before jsonb;
  v_variant variants;
begin
  perform require_owner();
  perform app.assert_bo_permission('catalog');
  select * into v_variant from variants where shop_id = v_shop and id = p_variant for update;
  if v_variant.id is null or not exists (select 1 from recipes where shop_id = v_shop and variant_id = p_variant) then
    raise exception 'rejected: unknown recipe';
  end if;
  v_before := app.recipe_json(v_shop, p_variant);
  delete from ingredient_use_carry where shop_id = v_shop and variant_id = p_variant;
  delete from recipes where shop_id = v_shop and variant_id = p_variant;
  update variants set made_to_order = false, updated_at = now() where shop_id = v_shop and id = p_variant and made_to_order;
  perform app.audit_write(v_shop, 'recipe.delete', 'recipe', p_variant, v_before, null);
end
$$;

-- Sets the item's own cost to the cost worked out from its recipe (the profit reports keep reading the item's cost, so nothing is
-- counted twice). For a weighed variant the cost is per kg (or per 100 g), like the variant's cost.
create function bo_recipe_apply_cost(p_variant text) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_cost integer;
  v_old integer;
begin
  perform require_owner();
  perform app.assert_bo_permission('catalog');
  select cost_sen into v_old from variants where shop_id = v_shop and id = p_variant for update;
  if not found then
    raise exception 'rejected: unknown item';
  end if;
  v_cost := app.recipe_unit_cost_sen(v_shop, p_variant);
  if v_cost is null then
    raise exception 'rejected: this item has no recipe';
  end if;
  update variants set cost_sen = v_cost, updated_at = now() where shop_id = v_shop and id = p_variant and cost_sen <> v_cost;
  -- (the price-change trigger of variants writes the audit row 'catalog.price_change' when the cost moved)
  return jsonb_build_object('costSen', v_cost, 'previousCostSen', v_old);
end
$$;

-- ---------------------------------------------------------------------------
-- The ingredient usage report: per ingredient, for MYT calendar days p_from..p_to (at most a year), one outlet or all (null).
-- used = sale_use + bake_use, returned = void_return, net = used - returned. The cost of the net use is qty x cost of a purchase
-- unit / its size at today's cost, rounded once per ingredient.
-- ---------------------------------------------------------------------------
create function bo_ingredient_usage(p_from date, p_to date, p_outlet text default null) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_outlet uuid;
  v_rows jsonb;
begin
  perform require_owner();
  perform app.assert_bo_permission('reports');
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 366 then
    raise exception 'rejected: choose a period of at most a year';
  end if;
  if p_outlet is not null and btrim(p_outlet) <> '' then
    if p_outlet !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       or not exists (select 1 from outlets o where o.shop_id = v_shop and o.id = p_outlet::uuid) then
      raise exception 'rejected: unknown outlet';
    end if;
    v_outlet := p_outlet::uuid;
  end if;
  select coalesce(jsonb_agg(to_jsonb(x) order by x.name, x.ingredient_id), '[]'::jsonb) into v_rows
    from (
      select i.id as ingredient_id, i.name, i.code, i.base_unit as unit, i.active,
             coalesce(sum(-m.qty) filter (where m.type in ('sale_use', 'bake_use')), 0)::bigint as used,
             coalesce(sum(m.qty) filter (where m.type = 'void_return'), 0)::bigint as returned,
             coalesce(sum(-m.qty) filter (where m.type in ('sale_use', 'bake_use')), 0)::bigint
               - coalesce(sum(m.qty) filter (where m.type = 'void_return'), 0)::bigint as net_used,
             coalesce(sum(m.qty) filter (where m.type = 'supplier_in'), 0)::bigint as received,
             coalesce(sum(-m.qty) filter (where m.type = 'disposal'), 0)::bigint as disposed,
             coalesce(sum(m.qty) filter (where m.type = 'adjustment'), 0)::bigint as adjusted,
             round((coalesce(sum(-m.qty) filter (where m.type in ('sale_use', 'bake_use')), 0)
                    - coalesce(sum(m.qty) filter (where m.type = 'void_return'), 0))::numeric
                   * i.cost_per_purchase_unit_sen / i.purchase_unit_size)::bigint as cost_sen
        from ingredients i
        join ingredient_movements m on m.shop_id = i.shop_id and m.ingredient_id = i.id
       where i.shop_id = v_shop
         and m.created_at >= p_from::timestamp at time zone 'Asia/Kuala_Lumpur'
         and m.created_at < (p_to + 1)::timestamp at time zone 'Asia/Kuala_Lumpur'
         and (v_outlet is null or m.outlet_id = v_outlet)
       group by i.id, i.name, i.code, i.base_unit, i.active, i.cost_per_purchase_unit_sen, i.purchase_unit_size
    ) x;
  return jsonb_build_object('from', p_from, 'to', p_to, 'rows', v_rows,
    'totalCostSen', (select coalesce(sum((r ->> 'cost_sen')::bigint), 0) from jsonb_array_elements(v_rows) r));
end
$$;

-- ---------------------------------------------------------------------------
-- Grants: only the signed-in client RPCs; every helper stays server-only.
-- ---------------------------------------------------------------------------
revoke all on function bo_ingredient_save(jsonb), bo_ingredient_delete(uuid), bo_ingredient_move(jsonb), bo_recipe_save(jsonb),
  bo_recipe_delete(text), bo_recipe_apply_cost(text), bo_ingredient_usage(date, date, text) from public, anon, authenticated;
grant execute on function bo_ingredient_save(jsonb), bo_ingredient_delete(uuid), bo_ingredient_move(jsonb), bo_recipe_save(jsonb),
  bo_recipe_delete(text), bo_recipe_apply_cost(text), bo_ingredient_usage(date, date, text) to authenticated;

-- (Variants gained a column: the tablet-side catalogue row is read with `select *`, so nothing else changes here.)
select app.apply_permission_gates();
