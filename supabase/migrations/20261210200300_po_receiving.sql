-- Receiving goods against a purchase order.
--
-- bo_po_receive records one receipt (its own document: who, when, what), writes a `supplier_in` stock movement per line at that
-- receipt's unit cost, moves the order to partly received or received, and audits it. It is one transaction. It is safe to retry
-- (the same request_id gives back the receipt it made; the same id with another payload is refused) and safe when two people
-- receive at once (the order row is locked first, and the remaining quantities are read after the lock). Receiving more than
-- the order still expects is refused unless the caller sets confirm_over. A line may also ask for the item's own cost to become
-- the receipt's price (needs the `catalog` permission as well, because it changes the catalogue).

-- ---------------------------------------------------------------------------
-- The one place a purchase order writes stock.
-- ---------------------------------------------------------------------------
create function app.po_post_stock(
  p_shop uuid, p_variant text, p_qty integer, p_unit_cost_sen integer, p_key text, p_ref text, p_supplier text, p_reason text
) returns text
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_id text := 'po-' || gen_random_uuid()::text;
begin
  -- The `stock` permission trigger lets this one write through for a caller who holds `purchasing` (see 20261210200000).
  perform set_config('app.po_receiving', 'on', true);
  insert into stock_movements (id, shop_id, device_id, variant_id, type, qty, unit_cost_sen, created_at, request_id, staff_id, ref_id, supplier_name, reason)
  values (v_id, p_shop, 'BO', p_variant, 'supplier_in', p_qty, p_unit_cost_sen, now(), p_key, 'BO', p_ref, nullif(p_supplier, ''), nullif(p_reason, ''));
  perform set_config('app.po_receiving', 'off', true);
  return v_id;
end
$$;
revoke all on function app.po_post_stock(uuid, text, integer, integer, text, text, text, text) from public, anon, authenticated;

-- A receipt as the back office shows it.
create function app.receipt_json(p_rc purchase_receipts, p_status text, p_duplicate boolean) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select jsonb_build_object('status', case when p_duplicate then 'duplicate' else 'ok' end, 'receiptId', p_rc.id, 'receiptNo', p_rc.receipt_no,
                            'poId', p_rc.po_id, 'poStatus', p_status, 'totalSen', p_rc.total_sen, 'overConfirmed', p_rc.over_confirmed)
$$;
revoke all on function app.receipt_json(purchase_receipts, text, boolean) from public, anon, authenticated;

-- p: { po_id, request_id, note?, confirm_over?, lines: [{ po_line_id, qty, unit_cost_sen?, update_cost? }] }
-- qty is in stock base units (grams for a weighed variant); unit_cost_sen defaults to the order line's cost.
create function bo_po_receive(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_po_id uuid;
  v_po purchase_orders;
  v_req text;
  v_note text;
  v_confirm boolean := false;
  v_lines jsonb;
  l jsonb;
  v_i integer;
  v_hash text;
  v_rc purchase_receipts;
  v_old purchase_receipts;
  v_pol purchase_order_lines;
  v_qty integer;
  v_cost integer;
  v_update boolean;
  v_over integer;
  v_total bigint := 0;
  v_line_total bigint;
  v_rl uuid;
  v_move text;
  v_supplier text;
  v_seen uuid[] := '{}';
  v_overs text[] := '{}';
  v_plan jsonb := '[]'::jsonb;
  v_all boolean;
  v_status text;
  v_label text;
begin
  perform require_owner();
  perform app.assert_bo_permission('purchasing');
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  v_po_id := app.po_uuid(p, 'po_id');
  v_req := app.po_text(p, 'request_id', 80, true);
  v_note := app.po_text(p, 'note', 500);
  if v_po_id is null then
    raise exception 'rejected: bad payload';
  end if;
  if p -> 'confirm_over' is not null and jsonb_typeof(p -> 'confirm_over') <> 'null' then
    if jsonb_typeof(p -> 'confirm_over') <> 'boolean' then
      raise exception 'rejected: bad payload';
    end if;
    v_confirm := (p ->> 'confirm_over')::boolean;
  end if;
  v_lines := p -> 'lines';
  if jsonb_typeof(v_lines) is distinct from 'array' or jsonb_array_length(v_lines) < 1 or jsonb_array_length(v_lines) > 200 then
    raise exception 'rejected: choose what arrived';
  end if;

  -- Everything below happens with the order locked: a second receiver waits here, then sees the first one's quantities.
  select * into v_po from purchase_orders where shop_id = v_shop and id = v_po_id for update;
  if not found then
    raise exception 'rejected: unknown purchase order';
  end if;

  -- A fingerprint of what is being asked, with the lines in a fixed order.
  select md5(v_po_id::text || '|' || v_confirm::text || '|' || v_note || '|' ||
             coalesce((select jsonb_agg(jsonb_build_object('l', x ->> 'po_line_id', 'q', x -> 'qty', 'c', x -> 'unit_cost_sen',
                                                           'u', coalesce(x -> 'update_cost', 'false'::jsonb))
                                        order by x ->> 'po_line_id')::text
                        from jsonb_array_elements(v_lines) x), ''))
    into v_hash;

  select * into v_old from purchase_receipts where shop_id = v_shop and request_id = v_req;
  if found then
    if v_old.payload_hash <> v_hash or v_old.po_id <> v_po_id then
      raise exception 'rejected: request id reused';
    end if;
    return app.receipt_json(v_old, v_po.status, true);
  end if;

  if v_po.status = 'draft' then
    raise exception 'rejected: send the order before receiving it';
  end if;
  if v_po.status not in ('sent', 'partly_received') then
    raise exception 'rejected: a % order cannot be received', replace(v_po.status, '_', ' ');
  end if;

  -- First pass: check every line and work out the amounts. Nothing is written yet.
  for v_i in 0 .. jsonb_array_length(v_lines) - 1 loop
    l := v_lines -> v_i;
    if jsonb_typeof(l) is distinct from 'object' then
      raise exception 'rejected: bad payload';
    end if;
    v_pol := null;
    select * into v_pol from purchase_order_lines
     where shop_id = v_shop and po_id = v_po.id and id = app.po_uuid(l, 'po_line_id');
    if v_pol.id is null then
      raise exception 'rejected: that item is not on this order';
    end if;
    if v_pol.id = any (v_seen) then
      raise exception 'rejected: an item is listed twice';
    end if;
    v_seen := v_seen || v_pol.id;
    v_qty := app.po_int(l, 'qty', 1, 10000000);
    v_cost := app.po_int(l, 'unit_cost_sen', 0, 100000000, v_pol.unit_cost_sen);
    v_update := false;
    if l -> 'update_cost' is not null and jsonb_typeof(l -> 'update_cost') <> 'null' then
      if jsonb_typeof(l -> 'update_cost') <> 'boolean' then
        raise exception 'rejected: bad payload';
      end if;
      v_update := (l ->> 'update_cost')::boolean;
    end if;
    if v_update then
      perform app.assert_bo_permission('catalog');
    end if;
    v_over := greatest(v_qty - greatest(v_pol.qty_ordered - v_pol.qty_received, 0), 0);
    if v_over > 0 then
      v_overs := v_overs || v_pol.description;
    end if;
    v_line_total := app.movement_cost_sen(v_qty, v_cost, v_pol.sold_by);
    v_total := v_total + v_line_total;
    v_plan := v_plan || jsonb_build_object('pol', v_pol.id, 'variant', v_pol.variant_id, 'kind', v_pol.line_kind, 'qty', v_qty, 'cost', v_cost,
                                           'total', v_line_total, 'over', v_over, 'update', v_update);
  end loop;
  if cardinality(v_overs) > 0 and not v_confirm then
    raise exception 'rejected: more than ordered: %. Confirm the extra to receive it', array_to_string(v_overs, ', ');
  end if;

  -- Second pass: the receipt, its lines, the stock, the order.
  select s.name into v_supplier from suppliers s where s.shop_id = v_shop and s.id = v_po.supplier_id;
  v_label := app.po_label(v_po.po_no);
  insert into purchase_receipts (shop_id, po_id, receipt_no, request_id, payload_hash, received_by, received_by_label, note, total_sen, over_confirmed)
  values (v_shop, v_po.id, (select coalesce(max(r.receipt_no), 0) + 1 from purchase_receipts r where r.shop_id = v_shop and r.po_id = v_po.id),
          v_req, v_hash, auth.uid(), app.user_label(), v_note, v_total, cardinality(v_overs) > 0)
  returning * into v_rc;

  for v_i in 0 .. jsonb_array_length(v_plan) - 1 loop
    l := v_plan -> v_i;
    v_rl := gen_random_uuid();
    v_move := app.po_post_stock(v_shop, l ->> 'variant', (l ->> 'qty')::integer, (l ->> 'cost')::integer, 'po-receipt:' || v_rl::text,
                                v_rc.id::text, v_supplier, v_label || ' receipt ' || v_rc.receipt_no);
    insert into purchase_receipt_lines (id, shop_id, receipt_id, po_line_id, line_kind, variant_id, qty, unit_cost_sen, line_total_sen,
                                        over_qty, cost_updated, movement_ref)
    values (v_rl, v_shop, v_rc.id, (l ->> 'pol')::uuid, l ->> 'kind', l ->> 'variant', (l ->> 'qty')::integer, (l ->> 'cost')::integer,
            (l ->> 'total')::bigint, (l ->> 'over')::integer, (l ->> 'update')::boolean, v_move);
    update purchase_order_lines set qty_received = qty_received + (l ->> 'qty')::integer where shop_id = v_shop and id = (l ->> 'pol')::uuid;
    if (l ->> 'update')::boolean then
      update variants set cost_sen = (l ->> 'cost')::integer, updated_at = now()
       where shop_id = v_shop and id = l ->> 'variant' and cost_sen <> (l ->> 'cost')::integer;
    end if;
  end loop;

  select bool_and(qty_received >= qty_ordered) into v_all from purchase_order_lines where shop_id = v_shop and po_id = v_po.id;
  v_status := case when v_all then 'received' else 'partly_received' end;
  update purchase_orders
     set status = v_status, closed_at = case when v_all then now() else closed_at end, version = version + 1, updated_at = now()
   where shop_id = v_shop and id = v_po.id;

  perform app.audit_write(v_shop, 'purchase_order.receive', 'purchase_order', v_po.id::text, null,
    jsonb_build_object('po', v_label, 'receipt_no', v_rc.receipt_no, 'lines', jsonb_array_length(v_plan), 'total_sen', v_total,
                       'over_confirmed', cardinality(v_overs) > 0, 'status', v_status));
  if v_status <> v_po.status then
    perform app.audit_write(v_shop, 'purchase_order.status', 'purchase_order', v_po.id::text,
      jsonb_build_object('status', v_po.status), jsonb_build_object('po', v_label, 'status', v_status));
  end if;
  return app.receipt_json(v_rc, v_status, false);
end
$$;

revoke all on function bo_po_receive(jsonb) from public, anon, authenticated;
grant execute on function bo_po_receive(jsonb) to authenticated;

select app.apply_permission_gates();
