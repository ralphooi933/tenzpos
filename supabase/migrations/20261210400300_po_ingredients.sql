-- Purchase orders can carry ingredient lines next to item lines.
--
-- Purchase order lines have a kind ("line_kind", 20261210200100). An ingredient line:
--   * names an ingredient (ingredient_id) and the size of its purchase unit AT THE TIME OF ORDER (pack_size, base units);
--   * counts in PURCHASE UNITS: qty_ordered / qty_received are purchase units (3 x "25 kg bag"), unit_cost_sen is the cost of ONE
--     purchase unit, and the line total is qty x cost exactly (sold_by stays 'unit'): nothing is divided by the pack size, so
--     nothing is rounded;
--   * when received, writes a supplier_in INGREDIENT movement to the order's outlet of qty x pack_size base units, remembering the
--     purchase quantity, cost and pack size. A line's "update cost" flag sets the ingredient's own cost per purchase unit (it needs
--     the `catalog` permission, as it does for an item line).
-- Permissions stay `purchasing` for the order and its receiving.

-- ---------------------------------------------------------------------------
-- Columns and checks
-- ---------------------------------------------------------------------------
alter table purchase_order_lines
  add column ingredient_id uuid null,
  add column pack_size integer null check (pack_size is null or pack_size >= 1),
  add constraint purchase_order_lines_ingredient_id_fkey foreign key (shop_id, ingredient_id) references ingredients (shop_id, id);
alter table purchase_order_lines drop constraint purchase_order_lines_kind_check;
alter table purchase_order_lines add constraint purchase_order_lines_kind_check check (
  (line_kind = 'variant' and variant_id is not null and ingredient_id is null and pack_size is null)
  or (line_kind = 'ingredient' and ingredient_id is not null and variant_id is null and pack_size is not null));
create unique index purchase_order_lines_ingredient_key on purchase_order_lines (shop_id, po_id, ingredient_id) where ingredient_id is not null;

alter table purchase_receipt_lines
  add column ingredient_id uuid null,
  add column pack_size integer null check (pack_size is null or pack_size >= 1),
  add constraint purchase_receipt_lines_ingredient_id_fkey foreign key (shop_id, ingredient_id) references ingredients (shop_id, id);
alter table purchase_receipt_lines drop constraint purchase_receipt_lines_kind_check;
alter table purchase_receipt_lines add constraint purchase_receipt_lines_kind_check check (
  (line_kind = 'variant' and variant_id is not null and ingredient_id is null and pack_size is null)
  or (line_kind = 'ingredient' and ingredient_id is not null and variant_id is null and pack_size is not null));

-- Once received, a line's identity stays fixed (the guard also watches the ingredient fields).
select app.patch_function_text('app.po_line_guard()'::regprocedure,
$f$    if new.line_kind is distinct from old.line_kind or new.variant_id is distinct from old.variant_id or new.sold_by is distinct from old.sold_by$f$,
$f$    if new.line_kind is distinct from old.line_kind or new.variant_id is distinct from old.variant_id or new.sold_by is distinct from old.sold_by
       or new.ingredient_id is distinct from old.ingredient_id or new.pack_size is distinct from old.pack_size$f$);

-- ---------------------------------------------------------------------------
-- Saving an order: a line may name `ingredient_id` instead of `variant_id`. qty is purchase units, unit_cost_sen is per purchase unit.
-- ---------------------------------------------------------------------------
create function app.po_add_ingredient_line(p_shop uuid, p_po uuid, p_line_no integer, p_ingredient text, p_qty integer, p_cost integer) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_ing ingredients;
begin
  begin
    select * into v_ing from ingredients where shop_id = p_shop and id = p_ingredient::uuid;
  exception when invalid_text_representation then
    raise exception 'rejected: bad payload';
  end;
  if v_ing.id is null then
    raise exception 'rejected: unknown ingredient on line %', p_line_no;
  end if;
  if not v_ing.active then
    raise exception 'rejected: % is switched off', v_ing.name;
  end if;
  if exists (select 1 from purchase_order_lines where shop_id = p_shop and po_id = p_po and ingredient_id = v_ing.id) then
    raise exception 'rejected: % is on the order twice', v_ing.name;
  end if;
  if p_qty::bigint * v_ing.purchase_unit_size > 1000000000 then
    raise exception 'rejected: that is too much of %', v_ing.name;
  end if;
  insert into purchase_order_lines (shop_id, po_id, line_no, line_kind, ingredient_id, pack_size, description, sold_by, qty_ordered, unit_cost_sen)
  values (p_shop, p_po, p_line_no, 'ingredient', v_ing.id, v_ing.purchase_unit_size,
          left(v_ing.name || case when btrim(v_ing.code) <> '' then ' (' || v_ing.code || ')' else '' end
               || ' - ' || case when btrim(v_ing.purchase_unit_name) <> '' then v_ing.purchase_unit_name
                                else v_ing.purchase_unit_size || ' ' || v_ing.base_unit end, 300),
          'unit', p_qty, p_cost);
end
$$;
revoke all on function app.po_add_ingredient_line(uuid, uuid, integer, text, integer, integer) from public, anon, authenticated;

select app.patch_function_text('public.bo_po_save(jsonb)'::regprocedure,
$f$if jsonb_typeof(l) is distinct from 'object' or jsonb_typeof(l -> 'variant_id') is distinct from 'string' then$f$,
$f$if jsonb_typeof(l) is distinct from 'object'
       or (jsonb_typeof(l -> 'variant_id') is distinct from 'string' and jsonb_typeof(l -> 'ingredient_id') is distinct from 'string') then$f$);
select app.patch_function_text('public.bo_po_save(jsonb)'::regprocedure,
$f$    v_cost := app.po_int(l, 'unit_cost_sen', 0, 100000000);$f$,
$f$    v_cost := app.po_int(l, 'unit_cost_sen', 0, 100000000);
    if jsonb_typeof(l -> 'variant_id') is distinct from 'string' then
      perform app.po_add_ingredient_line(v_shop, v_po.id, v_i + 1, l ->> 'ingredient_id', v_qty, v_cost);
      continue;
    end if;$f$);

-- ---------------------------------------------------------------------------
-- Receiving: one place writes the stock of a line, an item (stock movement) or an ingredient (ingredient movement).
-- ---------------------------------------------------------------------------
create function app.po_post_line(
  p_shop uuid, p_outlet uuid, p_plan jsonb, p_qty integer, p_cost integer, p_key text, p_ref text, p_supplier text, p_reason text
) returns text
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_ing ingredients;
  v_pack integer;
  v_base bigint;
  v_id uuid;
begin
  if p_plan ->> 'kind' is distinct from 'ingredient' then
    return app.po_post_stock(p_shop, p_outlet, p_plan ->> 'variant', p_qty, p_cost, p_key, p_ref, p_supplier, p_reason);
  end if;
  if p_outlet is null then
    raise exception 'rejected: outlet required';
  end if;
  select * into v_ing from ingredients where shop_id = p_shop and id = (p_plan ->> 'ingredient')::uuid for update;
  v_pack := (p_plan ->> 'pack')::integer;
  v_base := p_qty::bigint * v_pack;
  if v_base > 1000000000 then
    raise exception 'rejected: that is too much of %', v_ing.name;
  end if;
  insert into ingredient_movements (shop_id, outlet_id, ingredient_id, type, qty, purchase_qty, purchase_unit_cost_sen, pack_size,
                                    supplier_name, reason, request_id, created_by, created_by_label, ref)
  values (p_shop, p_outlet, v_ing.id, 'supplier_in', v_base::integer, p_qty, p_cost, v_pack, nullif(p_supplier, ''), coalesce(p_reason, ''),
          p_key, auth.uid(), app.user_label(), p_ref)
  returning id into v_id;
  if coalesce((p_plan ->> 'update')::boolean, false) then
    update ingredients set cost_per_purchase_unit_sen = p_cost, updated_at = now()
     where shop_id = p_shop and id = v_ing.id and cost_per_purchase_unit_sen <> p_cost;
  end if;
  return v_id::text;
end
$$;
revoke all on function app.po_post_line(uuid, uuid, jsonb, integer, integer, text, text, text, text) from public, anon, authenticated;

select app.patch_function_text('public.bo_po_receive(jsonb)'::regprocedure,
$f$jsonb_build_object('pol', v_pol.id, 'variant', v_pol.variant_id, 'kind', v_pol.line_kind,$f$,
$f$jsonb_build_object('pol', v_pol.id, 'variant', v_pol.variant_id, 'ingredient', v_pol.ingredient_id, 'pack', v_pol.pack_size, 'kind', v_pol.line_kind,$f$);
select app.patch_function_text('public.bo_po_receive(jsonb)'::regprocedure,
$f$app.po_post_stock(v_shop, v_po.outlet_id, l ->> 'variant',$f$,
$f$app.po_post_line(v_shop, v_po.outlet_id, l,$f$);
select app.patch_function_text('public.bo_po_receive(jsonb)'::regprocedure,
$f$line_kind, variant_id, qty, unit_cost_sen, line_total_sen,$f$,
$f$line_kind, variant_id, ingredient_id, pack_size, qty, unit_cost_sen, line_total_sen,$f$);
select app.patch_function_text('public.bo_po_receive(jsonb)'::regprocedure,
$f$l ->> 'kind', l ->> 'variant', (l ->> 'qty')::integer,$f$,
$f$l ->> 'kind', l ->> 'variant', nullif(l ->> 'ingredient', '')::uuid, nullif(l ->> 'pack', '')::integer, (l ->> 'qty')::integer,$f$);

select app.apply_permission_gates();
select app.assert_permission_gates();
