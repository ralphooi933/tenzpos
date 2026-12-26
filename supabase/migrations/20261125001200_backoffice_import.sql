-- The item import as one transaction. Before this the browser wrote the file a
-- row at a time, so a failure half way left a half imported catalog. The function applies the planned
-- rows (as the browser worked them out) in order and raises on the first bad one, which rolls the whole
-- call back. It trusts nothing: names, whole-sen amounts, categories, SKUs and clearance rules are all
-- checked again here. Owner-only.
--
-- p_rows is an array of
--   { line, action: 'create' | 'update', category, item, variant, sku,
--     price_sen, cost_sen | null, low_stock_threshold | null, clearance_sen | null, variant_id | null }
-- Returns { created, updated }.
create function bo_import_items(p_rows jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  r jsonb;
  v_line text;
  v_action text;
  v_cat text;
  v_item text;
  v_variant text;
  v_sku text;
  v_price integer;
  v_cost integer;
  v_thr integer;
  v_clear integer;
  v_dear integer;
  v_cat_id text;
  v_item_id text;
  v_base variants%rowtype;
  v_cl variants%rowtype;
  v_created integer := 0;
  v_updated integer := 0;
begin
  perform require_owner();
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then
    raise exception 'rejected: bad rows';
  end if;

  for r in select e from jsonb_array_elements(p_rows) e loop
    v_line := coalesce(r ->> 'line', '?');
    v_action := r ->> 'action';
    if v_action not in ('create', 'update') then
      raise exception 'rejected: line %: unknown action', v_line;
    end if;

    -- Amounts must be JSON numbers with no fraction, 0 or more.
    if jsonb_typeof(r -> 'price_sen') is distinct from 'number' or (r ->> 'price_sen')::numeric <> trunc((r ->> 'price_sen')::numeric)
       or (r ->> 'price_sen')::numeric < 0 or (r ->> 'price_sen')::numeric > 2000000000 then
      raise exception 'rejected: line %: price must be a whole number of sen, 0 or more', v_line;
    end if;
    v_price := (r ->> 'price_sen')::integer;
    v_cost := null;
    if jsonb_typeof(r -> 'cost_sen') is distinct from 'null' and r ? 'cost_sen' then
      if jsonb_typeof(r -> 'cost_sen') is distinct from 'number' or (r ->> 'cost_sen')::numeric <> trunc((r ->> 'cost_sen')::numeric)
         or (r ->> 'cost_sen')::numeric < 0 or (r ->> 'cost_sen')::numeric > 2000000000 then
        raise exception 'rejected: line %: cost must be a whole number of sen, 0 or more', v_line;
      end if;
      v_cost := (r ->> 'cost_sen')::integer;
    end if;
    v_thr := null;
    if jsonb_typeof(r -> 'low_stock_threshold') is distinct from 'null' and r ? 'low_stock_threshold' then
      if jsonb_typeof(r -> 'low_stock_threshold') is distinct from 'number'
         or (r ->> 'low_stock_threshold')::numeric <> trunc((r ->> 'low_stock_threshold')::numeric)
         or (r ->> 'low_stock_threshold')::numeric < 0 or (r ->> 'low_stock_threshold')::numeric > 2000000000 then
        raise exception 'rejected: line %: low-stock threshold must be a whole number, 0 or more', v_line;
      end if;
      v_thr := (r ->> 'low_stock_threshold')::integer;
    end if;
    v_clear := null;
    if jsonb_typeof(r -> 'clearance_sen') is distinct from 'null' and r ? 'clearance_sen' then
      if jsonb_typeof(r -> 'clearance_sen') is distinct from 'number'
         or (r ->> 'clearance_sen')::numeric <> trunc((r ->> 'clearance_sen')::numeric)
         or (r ->> 'clearance_sen')::numeric < 0 or (r ->> 'clearance_sen')::numeric > 2000000000 then
        raise exception 'rejected: line %: clearance price must be a whole number of sen, 0 or more', v_line;
      end if;
      v_clear := (r ->> 'clearance_sen')::integer;
      if v_clear > v_price then
        raise exception 'rejected: line %: clearance price cannot exceed the price', v_line;
      end if;
    end if;

    v_variant := btrim(coalesce(r ->> 'variant', ''));
    if v_variant = '' then
      raise exception 'rejected: line %: variant is required', v_line;
    end if;

    if v_action = 'update' then
      select * into v_base from variants where id = r ->> 'variant_id';
      if not found then
        raise exception 'rejected: line %: variant not found', v_line;
      end if;
      if v_base.is_clearance then
        raise exception 'rejected: line %: clearance versions are managed from their base variant', v_line;
      end if;
      v_dear := v_clear;
      if v_dear is null then
        select price_sen into v_dear from variants where clearance_of_variant_id = v_base.id and active;
      end if;
      if v_dear is not null and v_dear > v_price then
        raise exception 'rejected: line %: price cannot go below the clearance price', v_line;
      end if;
      -- The SKU, item and category of an existing variant are never changed by an import.
      update variants
         set name = v_variant, price_sen = v_price, cost_sen = coalesce(v_cost, cost_sen),
             low_stock_threshold = coalesce(v_thr, low_stock_threshold), updated_at = now()
       where id = v_base.id
       returning * into v_base;
      v_updated := v_updated + 1;
    else
      v_cat_id := null;
      v_item_id := null;
      v_cat := btrim(coalesce(r ->> 'category', ''));
      v_item := btrim(coalesce(r ->> 'item', ''));
      v_sku := btrim(coalesce(r ->> 'sku', ''));
      if v_cat = '' then raise exception 'rejected: line %: category is required', v_line; end if;
      if v_item = '' then raise exception 'rejected: line %: item is required', v_line; end if;
      if v_sku = '' then raise exception 'rejected: line %: SKU is required', v_line; end if;
      if exists (select 1 from variants where lower(sku) = lower(v_sku)) then
        raise exception 'rejected: line %: SKU already used', v_line;
      end if;

      -- An active category of that name wins; else an archived one is an error; else a new one.
      select id into v_cat_id from categories where lower(btrim(name)) = lower(v_cat) and active order by id limit 1;
      if v_cat_id is null then
        if exists (select 1 from categories where lower(btrim(name)) = lower(v_cat)) then
          raise exception 'rejected: line %: category "%" is archived', v_line, v_cat;
        end if;
        v_cat_id := gen_random_uuid()::text;
        insert into categories (id, name, sort_order, active)
          values (v_cat_id, v_cat, (select coalesce(max(sort_order), 0) + 1 from categories), true);
      end if;

      select id into v_item_id from items where category_id = v_cat_id and lower(btrim(name)) = lower(v_item) and active order by id limit 1;
      if v_item_id is null then
        if exists (select 1 from items where category_id = v_cat_id and lower(btrim(name)) = lower(v_item)) then
          raise exception 'rejected: line %: item "%" is archived', v_line, v_item;
        end if;
        v_item_id := gen_random_uuid()::text;
        insert into items (id, name, category_id, sort_order, active)
          values (v_item_id, v_item, v_cat_id, (select coalesce(max(sort_order), 0) + 1 from items where category_id = v_cat_id), true);
      end if;

      if exists (select 1 from variants where item_id = v_item_id and not is_clearance and lower(btrim(name)) = lower(v_variant)) then
        raise exception 'rejected: line %: that variant already exists', v_line;
      end if;

      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, low_stock_threshold, active)
        values (gen_random_uuid()::text, v_sku, v_item_id, v_cat_id, v_variant, v_price, coalesce(v_cost, 0), coalesce(v_thr, 0), true)
        returning * into v_base;
      v_created := v_created + 1;
    end if;

    -- The clearance version follows its base: name, SKU, cost.
    if v_clear is not null then
      if not v_base.active then
        raise exception 'rejected: line %: the base variant is archived, so it cannot have a clearance version', v_line;
      end if;
      select * into v_cl from variants where clearance_of_variant_id = v_base.id;
      if found then
        update variants
           set sku = v_base.sku || '-CL', name = v_base.name || ' (Clearance)', price_sen = v_clear,
               cost_sen = v_base.cost_sen, active = true, updated_at = now()
         where id = v_cl.id;
      else
        if exists (select 1 from variants where lower(sku) = lower(v_base.sku || '-CL')) then
          raise exception 'rejected: line %: SKU already used', v_line;
        end if;
        insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, low_stock_threshold,
                              is_clearance, clearance_of_variant_id, active)
          values (gen_random_uuid()::text, v_base.sku || '-CL', v_base.item_id, v_base.category_id,
                  v_base.name || ' (Clearance)', v_clear, v_base.cost_sen, 0, true, v_base.id, true);
      end if;
    elsif v_action = 'update' then
      -- A renamed or re-costed base moves its clearance along.
      update variants set name = v_base.name || ' (Clearance)', cost_sen = v_base.cost_sen, updated_at = now()
       where clearance_of_variant_id = v_base.id;
    end if;
  end loop;

  return jsonb_build_object('created', v_created, 'updated', v_updated);
end
$$;

revoke execute on function bo_import_items(jsonb) from public, anon;
grant execute on function bo_import_items(jsonb) to authenticated;
