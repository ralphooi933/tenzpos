-- request_hash: md5 of the request that created the row, so a request id reused with other contents is refused.
-- Null = nothing to compare with.
alter table purchase_orders add column request_hash text null;
alter table stock_transfers add column request_hash text null;
alter table stock_takes add column request_hash text null;
alter table ingredient_movements add column request_hash text null;

-- The functions below are their latest definitions (earlier patches included); create or replace keeps the grants.
CREATE OR REPLACE FUNCTION public.bo_ingredient_move(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  v_hash text;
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
  -- An identical retry is answered first, whatever has changed since.
  v_hash := md5((p - array['request_id', 'expected_on_hand'])::text);
  select * into v_old from ingredient_movements where shop_id = v_shop and request_id = p ->> 'request_id' and request_hash = v_hash;
  if found then
    return jsonb_build_object('status', 'duplicate', 'id', v_old.id,
      'onHand', (select coalesce(sum(qty), 0) from ingredient_movements where shop_id = v_shop and outlet_id = v_old.outlet_id and ingredient_id = v_old.ingredient_id));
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
    if v_old.ingredient_id <> v_ing.id or v_old.outlet_id <> v_outlet or v_old.request_hash <> v_hash then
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
                                    reason, supplier_name, request_id, created_by, created_by_label, ref, request_hash)
  values (v_shop, v_outlet, v_ing.id, v_type, v_qty::integer, v_pq, case when v_kind = 'stock_in' then v_cost end,
          case when v_kind = 'stock_in' then v_ing.purchase_unit_size end,
          v_reason, nullif(v_supplier, ''), v_req, auth.uid(), app.user_label(), 'manual', v_hash)
  returning id into v_id;

  perform app.audit_write(v_shop, 'ingredient.' || v_kind, 'ingredient', v_ing.id::text,
    jsonb_build_object('on_hand', v_on_hand),
    jsonb_build_object('ingredient', v_ing.name, 'qty', v_qty, 'unit', v_ing.base_unit, 'on_hand', v_on_hand + v_qty, 'outlet', v_outlet,
                       'reason', v_reason));
  return jsonb_build_object('status', 'ok', 'id', v_id, 'onHand', v_on_hand + v_qty);
end
$function$;

CREATE OR REPLACE FUNCTION public.bo_po_save(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  v_hash text;
  v_shop uuid := app.active_shop_id();
  v_id uuid;
  v_req text;
  v_po purchase_orders;
  v_supplier uuid;
  v_sup suppliers;
  v_ref text;
  v_remark text;
  v_date date;
  v_lines jsonb;
  l jsonb;
  v_i integer;
  v_variant variants;
  v_item text;
  v_qty integer;
  v_cost integer;
  v_total bigint := 0;
  v_seen text[] := '{}';
  v_new boolean;
begin
  perform require_owner();
  perform app.assert_bo_permission('purchasing');
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  v_id := app.po_uuid(p, 'id');
  v_supplier := app.po_uuid(p, 'supplier_id');
  -- An identical retry is answered first, whatever has changed since.
  if v_id is null then
    v_hash := md5((p - array['request_id', 'expected_on_hand'])::text);
    select * into v_po from purchase_orders where shop_id = v_shop and request_id = p ->> 'request_id' and request_hash = v_hash;
    if found then
      return app.po_json(v_po) || jsonb_build_object('duplicate', true);
    end if;
  end if;
  v_ref := app.po_text(p, 'reference', 80);
  v_remark := app.po_text(p, 'remark', 1000);
  if v_supplier is null then
    raise exception 'rejected: supplier required';
  end if;
  if p -> 'expected_date' is not null and jsonb_typeof(p -> 'expected_date') <> 'null' then
    if jsonb_typeof(p -> 'expected_date') <> 'string' or (p ->> 'expected_date') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
      raise exception 'rejected: expected date must be a date';
    end if;
    begin
      v_date := (p ->> 'expected_date')::date;
    exception when others then
      raise exception 'rejected: expected date must be a date';
    end;
  end if;
  v_lines := p -> 'lines';
  if jsonb_typeof(v_lines) is distinct from 'array' or jsonb_array_length(v_lines) < 1 then
    raise exception 'rejected: add at least one item';
  end if;
  if jsonb_array_length(v_lines) > 200 then
    raise exception 'rejected: at most 200 items on one order';
  end if;
  select * into v_sup from suppliers where shop_id = v_shop and id = v_supplier;
  if not found then
    raise exception 'rejected: unknown supplier';
  end if;

  v_new := v_id is null;
  if v_new then
    v_req := app.po_text(p, 'request_id', 80, true);
    select * into v_po from purchase_orders where shop_id = v_shop and request_id = v_req;
    if found then
      if v_po.request_hash <> v_hash then
        raise exception 'rejected: request id reused';
      end if;
      return app.po_json(v_po) || jsonb_build_object('duplicate', true);
    end if;
    if not v_sup.active then
      raise exception 'rejected: that supplier is switched off';
    end if;
    insert into purchase_orders (shop_id, po_no, request_id, supplier_id, reference, remark, expected_date, created_by, created_by_label, outlet_id, request_hash)
    values (v_shop, app.next_po_no(v_shop), v_req, v_supplier, v_ref, v_remark, v_date, auth.uid(), app.user_label(),
            app.po_pick_outlet(v_shop, null, p ->> 'outlet_id'), v_hash)
    returning * into v_po;
  else
    select * into v_po from purchase_orders where shop_id = v_shop and id = v_id for update;
    if not found then
      raise exception 'rejected: unknown purchase order';
    end if;
    if v_po.status <> 'draft' then
      raise exception 'rejected: only a draft can be edited';
    end if;
    if p -> 'base_version' is not null and jsonb_typeof(p -> 'base_version') <> 'null'
       and app.po_int(p, 'base_version', 1, 1000000000) <> v_po.version then
      raise exception 'rejected: this purchase order was changed by someone else; reload it';
    end if;
    if v_supplier <> v_po.supplier_id and not v_sup.active then
      raise exception 'rejected: that supplier is switched off';
    end if;
    update purchase_orders set supplier_id = v_supplier, outlet_id = app.po_pick_outlet(v_shop, v_po.outlet_id, p ->> 'outlet_id'), reference = v_ref, remark = v_remark, expected_date = v_date,
                               version = version + 1, updated_at = now()
     where shop_id = v_shop and id = v_po.id
     returning * into v_po;
    delete from purchase_order_lines where shop_id = v_shop and po_id = v_po.id;
  end if;

  for v_i in 0 .. jsonb_array_length(v_lines) - 1 loop
    l := v_lines -> v_i;
    if jsonb_typeof(l) is distinct from 'object'
       or (jsonb_typeof(l -> 'variant_id') is distinct from 'string' and jsonb_typeof(l -> 'ingredient_id') is distinct from 'string') then
      raise exception 'rejected: bad payload';
    end if;
    if coalesce(jsonb_typeof(l -> 'variant_id'), 'null') <> 'null' and coalesce(jsonb_typeof(l -> 'ingredient_id'), 'null') <> 'null' then
      raise exception 'rejected: line % must name either an item or an ingredient, not both', v_i + 1;
    end if;
    v_qty := app.po_int(l, 'qty', 1, 10000000);
    v_cost := app.po_int(l, 'unit_cost_sen', 0, 100000000);
    if jsonb_typeof(l -> 'variant_id') is distinct from 'string' then
      perform app.po_add_ingredient_line(v_shop, v_po.id, v_i + 1, l ->> 'ingredient_id', v_qty, v_cost);
      continue;
    end if;
    select * into v_variant from variants where shop_id = v_shop and id = l ->> 'variant_id';
    if not found then
      raise exception 'rejected: unknown item on line %', v_i + 1;
    end if;
    select i.name into v_item from items i where i.shop_id = v_shop and i.id = v_variant.item_id;
    if not v_variant.active then
      raise exception 'rejected: % is switched off', v_item || ' - ' || v_variant.name;
    end if;
    if v_variant.id = any (v_seen) then
      raise exception 'rejected: % is on the order twice', v_item || ' - ' || v_variant.name;
    end if;
    v_seen := v_seen || v_variant.id;
    insert into purchase_order_lines (shop_id, po_id, line_no, line_kind, variant_id, description, sold_by, qty_ordered, unit_cost_sen)
    values (v_shop, v_po.id, v_i + 1, 'variant', v_variant.id, left(v_item || ' - ' || v_variant.name || ' (' || v_variant.sku || ')', 300),
            v_variant.sold_by, v_qty, v_cost);
  end loop;

  select coalesce(sum(line_total_sen), 0) into v_total from purchase_order_lines where shop_id = v_shop and po_id = v_po.id;
  update purchase_orders set total_sen = v_total where shop_id = v_shop and id = v_po.id returning * into v_po;
  perform app.audit_write(v_shop, case when v_new then 'purchase_order.create' else 'purchase_order.update' end, 'purchase_order', v_po.id::text, null,
    jsonb_build_object('po', app.po_label(v_po.po_no), 'supplier', v_sup.name, 'lines', jsonb_array_length(v_lines), 'total_sen', v_total));
  return app.po_json(v_po);
end
$function$;

CREATE OR REPLACE FUNCTION public.bo_set_outlet_active(p_outlet uuid, p_active boolean)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  v_shop uuid := app.active_shop_id();
  o outlets;
begin
  perform require_owner();
  perform app.assert_bo_permission('settings');
  perform app.assert_shop_writable(v_shop);
  if p_active is null then
    raise exception 'rejected: bad payload';
  end if;
  select * into o from outlets where shop_id = v_shop and id = p_outlet for update;
  if not found then
    raise exception 'rejected: unknown outlet';
  end if;
  if o.active = p_active then
    return;
  end if;
  if not p_active then
    if o.is_default then
      raise exception 'rejected: the default outlet cannot be switched off';
    end if;
    if exists (
      select 1 from device_outlet_assignments a
      join app_users u on u.shop_id = a.shop_id and u.device_id = a.device_id and u.role = 'device' and u.revoked_at is null
      where a.shop_id = v_shop and a.outlet_id = p_outlet
        and a.from_at = (select max(x.from_at) from device_outlet_assignments x where x.shop_id = a.shop_id and x.device_id = a.device_id)
    ) then
      raise exception 'rejected: move its devices to another outlet first';
    end if;
    if exists (select 1 from shifts s where s.shop_id = v_shop and s.outlet_id = p_outlet and s.closed_at is null) then
      raise exception 'rejected: it has an open shift';
    end if;
    if exists (select 1 from preorders po where po.shop_id = v_shop and po.outlet_id = p_outlet and po.status in ('open', 'ready')) then
      raise exception 'rejected: it has open pre-orders';
    end if;
    if exists (select 1 from purchase_orders o2 where o2.shop_id = v_shop and o2.outlet_id = p_outlet and o2.status in ('sent', 'partly_received')) then
      raise exception 'rejected: a purchase order is still to be delivered there; receive, cancel or close it first';
    end if;
    if exists (select 1 from stock_takes t where t.shop_id = v_shop and t.outlet_id = p_outlet and t.status = 'draft') then
      raise exception 'rejected: it has an open stock-take; post or cancel it first';
    end if;
  end if;
  update outlets set active = p_active where shop_id = v_shop and id = p_outlet;
  perform app.audit_write(v_shop, case when p_active then 'outlet.activate' else 'outlet.deactivate' end, 'outlet', p_outlet::text,
    jsonb_build_object('active', not p_active), jsonb_build_object('active', p_active));
end
$function$;

CREATE OR REPLACE FUNCTION public.bo_stocktake_save(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  v_hash text;
  v_shop uuid := app.active_shop_id();
  v_id uuid;
  v_req text;
  v_st stock_takes;
  v_outlet uuid;
  v_remark text;
  v_blind boolean := false;
  v_cats text[] := '{}';
  v_scope text := 'all';
  v_label text := 'All items';
  v_cat jsonb;
  v_n integer;
begin
  perform require_owner();
  perform app.assert_bo_permission('stock');
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  v_id := app.po_uuid(p, 'id');
  v_remark := app.po_text(p, 'remark', 1000);

  -- An identical retry is answered first, whatever has changed since.
  if v_id is null then
    v_hash := md5((p - array['request_id', 'expected_on_hand'])::text);
    select * into v_st from stock_takes where shop_id = v_shop and request_id = p ->> 'request_id' and request_hash = v_hash;
    if found then
      return app.stocktake_json(v_st) || jsonb_build_object('duplicate', true);
    end if;
  end if;
  if v_id is not null then
    select * into v_st from stock_takes where shop_id = v_shop and id = v_id for update;
    if not found then
      raise exception 'rejected: unknown stock-take';
    end if;
    if v_st.status <> 'draft' then
      raise exception 'rejected: a % stock-take cannot be edited', v_st.status;
    end if;
    if p -> 'base_version' is not null and jsonb_typeof(p -> 'base_version') <> 'null'
       and app.po_int(p, 'base_version', 1, 1000000000) <> v_st.version then
      raise exception 'rejected: this stock-take was changed by someone else; reload it';
    end if;
    update stock_takes set remark = v_remark, version = version + 1, updated_at = now() where shop_id = v_shop and id = v_st.id returning * into v_st;
    return app.stocktake_json(v_st);
  end if;

  v_req := app.po_text(p, 'request_id', 80, true);
  select * into v_st from stock_takes where shop_id = v_shop and request_id = v_req;
  if found then
    if v_st.request_hash <> v_hash then
      raise exception 'rejected: request id reused';
    end if;
    return app.stocktake_json(v_st) || jsonb_build_object('duplicate', true);
  end if;
  if p -> 'outlet_id' is null or jsonb_typeof(p -> 'outlet_id') = 'null' then
    -- (a shop with one active outlet may leave it out, as the stock RPCs allow)
    v_outlet := app.require_outlet(v_shop, null);
  elsif jsonb_typeof(p -> 'outlet_id') <> 'string' then
    raise exception 'rejected: bad payload';
  else
    v_outlet := app.require_outlet(v_shop, p ->> 'outlet_id');
  end if;
  if p -> 'blind' is not null and jsonb_typeof(p -> 'blind') <> 'null' then
    if jsonb_typeof(p -> 'blind') <> 'boolean' then
      raise exception 'rejected: bad payload';
    end if;
    v_blind := (p ->> 'blind')::boolean;
  end if;
  if p -> 'category_ids' is not null and jsonb_typeof(p -> 'category_ids') <> 'null' then
    if jsonb_typeof(p -> 'category_ids') <> 'array' then
      raise exception 'rejected: bad payload';
    end if;
    for v_cat in select * from jsonb_array_elements(p -> 'category_ids') loop
      if jsonb_typeof(v_cat) <> 'string' then
        raise exception 'rejected: bad payload';
      end if;
      if not exists (select 1 from categories c where c.shop_id = v_shop and c.id = v_cat #>> '{}') then
        raise exception 'rejected: unknown category';
      end if;
      v_cats := v_cats || (v_cat #>> '{}');
    end loop;
  end if;
  if cardinality(v_cats) > 0 then
    v_scope := 'categories';
    select left(string_agg(c.name, ', ' order by c.name), 500) into v_label from categories c where c.shop_id = v_shop and c.id = any (v_cats);
  end if;

  select count(*) into v_n
    from variants v
   where v.shop_id = v_shop and (v_scope = 'all' or v.category_id = any (v_cats))
     and (v.active or app.outlet_on_hand(v_shop, v_outlet, v.id) <> 0);
  if v_n = 0 then
    raise exception 'rejected: there are no items to count';
  end if;
  if v_n > 5000 then
    raise exception 'rejected: too many items for one sheet (%): choose categories', v_n;
  end if;

  insert into stock_takes (shop_id, take_no, request_id, outlet_id, scope, scope_label, blind, remark, created_by, created_by_label, request_hash)
  values (v_shop, app.next_stocktake_no(v_shop), v_req, v_outlet, v_scope, v_label, v_blind, v_remark, auth.uid(), app.user_label(), v_hash)
  returning * into v_st;
  insert into stock_take_lines (shop_id, stocktake_id, line_no, line_kind, variant_id, description, category_name, sold_by, unit_cost_sen)
  select v_shop, v_st.id, row_number() over (order by lower(i.name), lower(v.name), v.id), 'variant', v.id,
         left(i.name || ' - ' || v.name || ' (' || v.sku || ')', 300), left(coalesce(c.name, ''), 120), v.sold_by, v.cost_sen
    from variants v
    join items i on i.shop_id = v.shop_id and i.id = v.item_id
    left join categories c on c.shop_id = v.shop_id and c.id = v.category_id
   where v.shop_id = v_shop and (v_scope = 'all' or v.category_id = any (v_cats))
     and (v.active or app.outlet_on_hand(v_shop, v_outlet, v.id) <> 0);
  perform app.audit_write(v_shop, 'stocktake.create', 'stocktake', v_st.id::text, null,
    jsonb_build_object('stocktake', app.stocktake_label(v_st.take_no), 'outlet', app.outlet_name(v_shop, v_outlet), 'scope', v_label,
                       'blind', v_blind, 'lines', v_n));
  return app.stocktake_json(v_st);
end
$function$;

CREATE OR REPLACE FUNCTION public.bo_transfer_save(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  v_hash text;
  v_shop uuid := app.active_shop_id();
  v_id uuid;
  v_req text;
  v_tr stock_transfers;
  v_from uuid;
  v_to uuid;
  v_remark text;
  v_lines jsonb;
  l jsonb;
  v_i integer;
  v_variant variants;
  v_item text;
  v_qty integer;
  v_seen text[] := '{}';
  v_new boolean;
begin
  perform require_owner();
  perform app.assert_bo_permission('stock');
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  v_id := app.po_uuid(p, 'id');
  v_remark := app.po_text(p, 'remark', 1000);
  -- An identical retry is answered first, whatever has changed since.
  if v_id is null then
    v_hash := md5((p - array['request_id', 'expected_on_hand'])::text);
    select * into v_tr from stock_transfers where shop_id = v_shop and request_id = p ->> 'request_id' and request_hash = v_hash;
    if found then
      return app.transfer_json(v_tr) || jsonb_build_object('duplicate', true);
    end if;
  end if;
  if p -> 'from_outlet_id' is null or jsonb_typeof(p -> 'from_outlet_id') = 'null' then
    raise exception 'rejected: choose the outlet the goods come from';
  end if;
  if p -> 'to_outlet_id' is null or jsonb_typeof(p -> 'to_outlet_id') = 'null' then
    raise exception 'rejected: choose the outlet the goods go to';
  end if;
  if jsonb_typeof(p -> 'from_outlet_id') <> 'string' or jsonb_typeof(p -> 'to_outlet_id') <> 'string' then
    raise exception 'rejected: bad payload';
  end if;
  v_from := app.require_outlet(v_shop, p ->> 'from_outlet_id');
  v_to := app.require_outlet(v_shop, p ->> 'to_outlet_id');
  if v_from = v_to then
    raise exception 'rejected: the two outlets must be different';
  end if;
  v_lines := p -> 'lines';
  if jsonb_typeof(v_lines) is distinct from 'array' or jsonb_array_length(v_lines) < 1 then
    raise exception 'rejected: add at least one item';
  end if;
  if jsonb_array_length(v_lines) > 200 then
    raise exception 'rejected: at most 200 items on one transfer';
  end if;

  v_new := v_id is null;
  if v_new then
    v_req := app.po_text(p, 'request_id', 80, true);
    select * into v_tr from stock_transfers where shop_id = v_shop and request_id = v_req;
    if found then
      if v_tr.request_hash <> v_hash then
        raise exception 'rejected: request id reused';
      end if;
      return app.transfer_json(v_tr) || jsonb_build_object('duplicate', true);
    end if;
    insert into stock_transfers (shop_id, transfer_no, request_id, from_outlet_id, to_outlet_id, remark, created_by, created_by_label, request_hash)
    values (v_shop, app.next_transfer_no(v_shop), v_req, v_from, v_to, v_remark, auth.uid(), app.user_label(), v_hash)
    returning * into v_tr;
  else
    select * into v_tr from stock_transfers where shop_id = v_shop and id = v_id for update;
    if not found then
      raise exception 'rejected: unknown transfer';
    end if;
    if v_tr.status <> 'draft' then
      raise exception 'rejected: only a draft can be edited';
    end if;
    if p -> 'base_version' is not null and jsonb_typeof(p -> 'base_version') <> 'null'
       and app.po_int(p, 'base_version', 1, 1000000000) <> v_tr.version then
      raise exception 'rejected: this transfer was changed by someone else; reload it';
    end if;
    update stock_transfers set from_outlet_id = v_from, to_outlet_id = v_to, remark = v_remark, version = version + 1, updated_at = now()
     where shop_id = v_shop and id = v_tr.id
     returning * into v_tr;
    delete from stock_transfer_lines where shop_id = v_shop and transfer_id = v_tr.id;
  end if;

  for v_i in 0 .. jsonb_array_length(v_lines) - 1 loop
    l := v_lines -> v_i;
    if jsonb_typeof(l) is distinct from 'object' or jsonb_typeof(l -> 'variant_id') is distinct from 'string' then
      raise exception 'rejected: bad payload';
    end if;
    if l -> 'kind' is not null and jsonb_typeof(l -> 'kind') <> 'null' and l ->> 'kind' is distinct from 'variant' then
      raise exception 'rejected: only finished goods can be transferred for now';
    end if;
    v_qty := app.po_int(l, 'qty', 1, 10000000);
    select * into v_variant from variants where shop_id = v_shop and id = l ->> 'variant_id';
    if not found then
      raise exception 'rejected: unknown item on line %', v_i + 1;
    end if;
    select i.name into v_item from items i where i.shop_id = v_shop and i.id = v_variant.item_id;
    if not v_variant.active then
      raise exception 'rejected: % is switched off', v_item || ' - ' || v_variant.name;
    end if;
    if v_variant.id = any (v_seen) then
      raise exception 'rejected: % is on the transfer twice', v_item || ' - ' || v_variant.name;
    end if;
    v_seen := v_seen || v_variant.id;
    insert into stock_transfer_lines (shop_id, transfer_id, line_no, line_kind, variant_id, description, sold_by, qty)
    values (v_shop, v_tr.id, v_i + 1, 'variant', v_variant.id, left(v_item || ' - ' || v_variant.name || ' (' || v_variant.sku || ')', 300),
            v_variant.sold_by, v_qty);
  end loop;

  perform app.audit_write(v_shop, case when v_new then 'stock_transfer.create' else 'stock_transfer.update' end, 'stock_transfer', v_tr.id::text, null,
    jsonb_build_object('transfer', app.transfer_label(v_tr.transfer_no), 'from', app.outlet_name(v_shop, v_from), 'to', app.outlet_name(v_shop, v_to),
                       'lines', jsonb_array_length(v_lines)));
  return app.transfer_json(v_tr);
end
$function$;

select app.assert_permission_gates();
