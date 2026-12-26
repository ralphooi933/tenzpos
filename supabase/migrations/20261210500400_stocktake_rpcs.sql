-- The back-office RPCs for stock-takes. See 20261210500300 for the method (the variance compares the count with the
-- stock at the moment the line was counted, not at the moment of posting).
--
-- Every RPC is require_owner() + the `stock` permission, filters by the active shop, and is granted to `authenticated` only.
-- Posting is one transaction under a lock on the sheet and is safe to retry (same request id = same result).

create function app.next_stocktake_no(p_shop uuid) returns integer
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_no integer;
begin
  insert into stocktake_counters (shop_id, last_no) values (p_shop, 1)
  on conflict (shop_id) do update set last_no = stocktake_counters.last_no + 1
  returning last_no into v_no;
  return v_no;
end
$$;

create function app.stocktake_label(p_no integer) returns text
language sql immutable set search_path = pg_catalog
as $$
  select 'ST-' || lpad(p_no::text, greatest(4, length(p_no::text)), '0')
$$;

create function app.stocktake_json(p_st stock_takes) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select jsonb_build_object('id', p_st.id, 'takeNo', p_st.take_no, 'label', app.stocktake_label(p_st.take_no), 'status', p_st.status,
                            'version', p_st.version, 'outletId', p_st.outlet_id)
$$;

-- ---------------------------------------------------------------------------
-- Create a sheet (every line made now), or edit a draft's remark
-- ---------------------------------------------------------------------------
-- p: { id? (edit: remark only), request_id (create), base_version? (edit), outlet_id, category_ids? (none or empty = all items), blind?, remark? }
-- The lines are the shop's active items (and inactive ones that still have stock at the outlet), in the chosen categories.
create function bo_stocktake_save(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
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

  insert into stock_takes (shop_id, take_no, request_id, outlet_id, scope, scope_label, blind, remark, created_by, created_by_label)
  values (v_shop, app.next_stocktake_no(v_shop), v_req, v_outlet, v_scope, v_label, v_blind, v_remark, auth.uid(), app.user_label())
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
$$;

-- ---------------------------------------------------------------------------
-- Save counts (part-way, by anyone with the permission)
-- ---------------------------------------------------------------------------
-- p: { id, lines: [{ line_id, counted_qty (whole number, 0 or more; null = not counted), note? }] }
-- A count that differs from the saved one records the outlet's system stock of that moment next to it (expected_qty). Saving the same
-- count again changes nothing; a new count takes a new snapshot; null puts the line back to "not counted".
create function bo_stocktake_count(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_st stock_takes;
  v_lines jsonb;
  x jsonb;
  v_i integer;
  l stock_take_lines;
  v_qty integer;
  v_has_qty boolean;
  v_note text;
  v_changed integer := 0;
  v_cost integer;
begin
  perform require_owner();
  perform app.assert_bo_permission('stock');
  if jsonb_typeof(p) is distinct from 'object' or app.po_uuid(p, 'id') is null then
    raise exception 'rejected: bad payload';
  end if;
  v_lines := p -> 'lines';
  if jsonb_typeof(v_lines) is distinct from 'array' or jsonb_array_length(v_lines) < 1 or jsonb_array_length(v_lines) > 1000 then
    raise exception 'rejected: bad payload';
  end if;
  select * into v_st from stock_takes where shop_id = v_shop and id = app.po_uuid(p, 'id') for update;
  if not found then
    raise exception 'rejected: unknown stock-take';
  end if;
  if v_st.status <> 'draft' then
    raise exception 'rejected: a % stock-take cannot be edited', v_st.status;
  end if;
  if not exists (select 1 from outlets o where o.shop_id = v_shop and o.id = v_st.outlet_id and o.active) then
    raise exception 'rejected: the outlet is switched off';
  end if;
  for v_i in 0 .. jsonb_array_length(v_lines) - 1 loop
    x := v_lines -> v_i;
    if jsonb_typeof(x) is distinct from 'object' then
      raise exception 'rejected: bad payload';
    end if;
    l := null;
    select * into l from stock_take_lines where shop_id = v_shop and stocktake_id = v_st.id and id = app.po_uuid(x, 'line_id');
    if l.id is null then
      raise exception 'rejected: that item is not on this stock-take';
    end if;
    v_has_qty := x -> 'counted_qty' is not null and jsonb_typeof(x -> 'counted_qty') <> 'null';
    v_qty := case when v_has_qty then app.po_int(x, 'counted_qty', 0, 10000000) else null end;
    v_note := case when x ? 'note' then app.po_text(x, 'note', 200) else l.note end;
    if v_qty is not distinct from l.counted_qty then
      if v_note is distinct from l.note then
        update stock_take_lines set note = v_note where shop_id = v_shop and id = l.id;
        v_changed := v_changed + 1;
      end if;
      continue;
    end if;
    if v_qty is null then
      update stock_take_lines set counted_qty = null, expected_qty = null, counted_at = null, counted_by_label = '', note = v_note
       where shop_id = v_shop and id = l.id;
    else
      select v.cost_sen into v_cost from variants v where v.shop_id = v_shop and v.id = l.variant_id;
      update stock_take_lines
         set counted_qty = v_qty, expected_qty = app.outlet_on_hand(v_shop, v_st.outlet_id, l.variant_id)::integer,
             unit_cost_sen = coalesce(v_cost, l.unit_cost_sen), counted_at = now(), counted_by_label = app.user_label(), note = v_note
       where shop_id = v_shop and id = l.id;
    end if;
    v_changed := v_changed + 1;
  end loop;
  if v_changed > 0 then
    update stock_takes set version = version + 1, updated_at = now() where shop_id = v_shop and id = v_st.id returning * into v_st;
  end if;
  return jsonb_build_object('id', v_st.id, 'version', v_st.version, 'changed', v_changed);
end
$$;

-- ---------------------------------------------------------------------------
-- Read a sheet with its lines and totals
-- ---------------------------------------------------------------------------
-- p: { id, reveal? }. The expected quantity and everything worked out from it are left out (null) while a BLIND sheet is still a draft,
-- unless reveal is true (the review step before posting). A posted or cancelled sheet shows everything.
create function bo_stocktake_get(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_st stock_takes;
  v_reveal boolean := false;
  v_hidden boolean;
  v_lines jsonb;
  v_sum jsonb;
begin
  perform require_owner();
  perform app.assert_bo_permission('stock');
  if jsonb_typeof(p) is distinct from 'object' or app.po_uuid(p, 'id') is null then
    raise exception 'rejected: bad payload';
  end if;
  if p -> 'reveal' is not null and jsonb_typeof(p -> 'reveal') = 'boolean' then
    v_reveal := (p ->> 'reveal')::boolean;
  end if;
  select * into v_st from stock_takes where shop_id = v_shop and id = app.po_uuid(p, 'id');
  if not found then
    raise exception 'rejected: unknown stock-take';
  end if;
  v_hidden := v_st.blind and v_st.status = 'draft' and not v_reveal;

  with x as (
    select l.*,
           case when l.counted_qty is null then null
                when v_st.status = 'posted' then l.variance_qty
                else l.counted_qty - l.expected_qty end as var_qty
      from stock_take_lines l where l.shop_id = v_shop and l.stocktake_id = v_st.id
  ), y as (
    select x.*, case when x.var_qty is null then null else app.movement_cost_sen(x.var_qty, x.unit_cost_sen, x.sold_by) end as var_sen from x
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', y.id, 'lineNo', y.line_no, 'variantId', y.variant_id, 'description', y.description, 'category', y.category_name,
           'soldBy', y.sold_by, 'unitCostSen', y.unit_cost_sen, 'countedQty', y.counted_qty,
           'expectedQty', case when v_hidden then null else y.expected_qty end,
           'varianceQty', case when v_hidden then null else y.var_qty end,
           'varianceSen', case when v_hidden then null else y.var_sen end,
           'countedAt', y.counted_at, 'countedBy', y.counted_by_label, 'note', y.note) order by y.line_no), '[]'::jsonb),
         jsonb_build_object(
           'lines', count(*), 'counted', count(*) filter (where y.counted_qty is not null), 'uncounted', count(*) filter (where y.counted_qty is null),
           'matching', case when v_hidden then null else count(*) filter (where y.var_qty = 0) end,
           'over', case when v_hidden then null else count(*) filter (where y.var_qty > 0) end,
           'under', case when v_hidden then null else count(*) filter (where y.var_qty < 0) end,
           'gainSen', case when v_hidden then null else coalesce(sum(y.var_sen) filter (where y.var_sen > 0), 0) end,
           'lossSen', case when v_hidden then null else coalesce(-sum(y.var_sen) filter (where y.var_sen < 0), 0) end,
           'varianceSen', case when v_hidden then null else coalesce(sum(y.var_sen), 0) end)
    into v_lines, v_sum
    from y;

  return app.stocktake_json(v_st) || jsonb_build_object(
    'outletName', app.outlet_name(v_shop, v_st.outlet_id), 'scope', v_st.scope, 'scopeLabel', v_st.scope_label, 'blind', v_st.blind,
    'hidden', v_hidden, 'remark', v_st.remark, 'createdByLabel', v_st.created_by_label, 'createdAt', v_st.created_at,
    'postedAt', v_st.posted_at, 'postedByLabel', v_st.posted_by_label, 'cancelledAt', v_st.cancelled_at, 'cancelReason', v_st.cancel_reason,
    'summary', v_sum, 'lines', v_lines);
end
$$;

-- ---------------------------------------------------------------------------
-- Post: the variance becomes adjustment movements (once, after confirmation)
-- ---------------------------------------------------------------------------
-- p: { id, request_id, confirm (must be true), base_version }. base_version is the version the person reviewed: if anyone changed a
-- count since, posting is refused and the review is shown again. Counted lines with a variance each write one `adjustment`
-- movement for counted - expected_at_count at the sheet's outlet, linked to the sheet (ref_id) and valued at the line's cost.
-- Lines nobody counted are listed in the result and not touched. At least one line must be counted.
create function app.stocktake_result(p_st stock_takes, p_status text) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select app.stocktake_json(p_st) || jsonb_build_object(
    'status', p_status, 'stocktakeStatus', p_st.status, 'counted', p_st.posted_counted, 'adjusted', p_st.posted_adjusted,
    'varianceSen', p_st.posted_variance_sen, 'gainSen', p_st.posted_gain_sen, 'lossSen', p_st.posted_loss_sen,
    'uncounted', coalesce((select jsonb_agg(jsonb_build_object('lineId', l.id, 'description', l.description) order by l.line_no)
                             from stock_take_lines l where l.shop_id = p_st.shop_id and l.stocktake_id = p_st.id and l.counted_qty is null), '[]'::jsonb))
$$;

create function bo_stocktake_post(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_st stock_takes;
  v_req text;
  l stock_take_lines;
  v_var integer;
  v_sen bigint;
  v_move text;
  v_counted integer := 0;
  v_adjusted integer := 0;
  v_gain bigint := 0;
  v_loss bigint := 0;
  v_label text;
begin
  perform require_owner();
  perform app.assert_bo_permission('stock');
  if jsonb_typeof(p) is distinct from 'object' or app.po_uuid(p, 'id') is null then
    raise exception 'rejected: bad payload';
  end if;
  v_req := app.po_text(p, 'request_id', 80, true);
  select * into v_st from stock_takes where shop_id = v_shop and id = app.po_uuid(p, 'id') for update;
  if not found then
    raise exception 'rejected: unknown stock-take';
  end if;
  if v_st.post_request_id = v_req then
    return app.stocktake_result(v_st, 'duplicate');
  end if;
  if v_st.status = 'posted' then
    raise exception 'rejected: this stock-take was already posted';
  end if;
  if v_st.status = 'cancelled' then
    raise exception 'rejected: a cancelled stock-take cannot be posted';
  end if;
  if p -> 'confirm' is distinct from 'true'::jsonb then
    raise exception 'rejected: confirm the variance to post it';
  end if;
  if p -> 'base_version' is null or jsonb_typeof(p -> 'base_version') = 'null' then
    raise exception 'rejected: review the stock-take before posting it';
  end if;
  if app.po_int(p, 'base_version', 1, 1000000000) <> v_st.version then
    raise exception 'rejected: the counts changed since you reviewed them; review the stock-take again';
  end if;
  if not exists (select 1 from outlets o where o.shop_id = v_shop and o.id = v_st.outlet_id and o.active) then
    raise exception 'rejected: the outlet is switched off';
  end if;
  if not exists (select 1 from stock_take_lines where shop_id = v_shop and stocktake_id = v_st.id and counted_qty is not null) then
    raise exception 'rejected: nothing has been counted yet';
  end if;
  v_label := app.stocktake_label(v_st.take_no);

  for l in select * from stock_take_lines where shop_id = v_shop and stocktake_id = v_st.id and counted_qty is not null order by line_no loop
    v_counted := v_counted + 1;
    v_var := l.counted_qty - l.expected_qty;
    v_move := null;
    if v_var <> 0 then
      v_move := app.post_bo_stock(v_shop, v_st.outlet_id, l.variant_id, 'adjustment', v_var, l.unit_cost_sen, 'st:' || l.id::text, v_st.id::text,
                                  'Stock-take ' || v_label);
      v_adjusted := v_adjusted + 1;
      v_sen := app.movement_cost_sen(v_var, l.unit_cost_sen, l.sold_by);
      if v_sen > 0 then
        v_gain := v_gain + v_sen;
      else
        v_loss := v_loss - v_sen;
      end if;
    end if;
    update stock_take_lines set variance_qty = v_var, adjustment_movement = v_move where shop_id = v_shop and id = l.id;
  end loop;

  update stock_takes
     set status = 'posted', posted_at = now(), posted_by_label = app.user_label(), post_request_id = v_req, posted_counted = v_counted,
         posted_uncounted = (select count(*) from stock_take_lines where shop_id = v_shop and stocktake_id = v_st.id and counted_qty is null),
         posted_adjusted = v_adjusted, posted_variance_sen = v_gain - v_loss, posted_gain_sen = v_gain, posted_loss_sen = v_loss,
         version = version + 1, updated_at = now()
   where shop_id = v_shop and id = v_st.id
   returning * into v_st;
  perform app.audit_write(v_shop, 'stocktake.post', 'stocktake', v_st.id::text, jsonb_build_object('status', 'draft'),
    jsonb_build_object('stocktake', v_label, 'outlet', app.outlet_name(v_shop, v_st.outlet_id), 'counted', v_counted,
                       'uncounted', v_st.posted_uncounted, 'adjusted', v_adjusted, 'gain_sen', v_gain, 'loss_sen', v_loss, 'status', 'posted'));
  return app.stocktake_result(v_st, 'ok');
end
$$;

-- p: { id, reason? }. Only a draft; nothing was written to stock, so nothing is undone.
create function bo_stocktake_cancel(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_st stock_takes;
  v_reason text;
begin
  perform require_owner();
  perform app.assert_bo_permission('stock');
  if jsonb_typeof(p) is distinct from 'object' or app.po_uuid(p, 'id') is null then
    raise exception 'rejected: bad payload';
  end if;
  v_reason := app.po_text(p, 'reason', 200);
  select * into v_st from stock_takes where shop_id = v_shop and id = app.po_uuid(p, 'id') for update;
  if not found then
    raise exception 'rejected: unknown stock-take';
  end if;
  if v_st.status = 'cancelled' then
    return app.stocktake_json(v_st) || jsonb_build_object('duplicate', true);
  end if;
  if v_st.status = 'posted' then
    raise exception 'rejected: a posted stock-take cannot be cancelled';
  end if;
  update stock_takes set status = 'cancelled', cancelled_at = now(), cancelled_by_label = app.user_label(), cancel_reason = v_reason,
                         version = version + 1, updated_at = now()
   where shop_id = v_shop and id = v_st.id returning * into v_st;
  perform app.audit_write(v_shop, 'stocktake.cancel', 'stocktake', v_st.id::text, jsonb_build_object('status', 'draft'),
    jsonb_build_object('stocktake', app.stocktake_label(v_st.take_no), 'reason', v_reason, 'status', 'cancelled'));
  return app.stocktake_json(v_st);
end
$$;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
revoke all on function app.next_stocktake_no(uuid), app.stocktake_label(integer), app.stocktake_json(stock_takes), app.stocktake_result(stock_takes, text)
  from public, anon, authenticated;
revoke all on function bo_stocktake_save(jsonb), bo_stocktake_count(jsonb), bo_stocktake_get(jsonb), bo_stocktake_post(jsonb), bo_stocktake_cancel(jsonb)
  from public, anon, authenticated;
grant execute on function bo_stocktake_save(jsonb), bo_stocktake_count(jsonb), bo_stocktake_get(jsonb), bo_stocktake_post(jsonb), bo_stocktake_cancel(jsonb)
  to authenticated;

select app.apply_permission_gates();
select app.assert_permission_gates();
