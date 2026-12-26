-- The back-office RPCs for stock transfers.
--
-- Every RPC runs as the function owner, checks the caller is an owner or manager of the active shop (require_owner), holds the
-- `stock` permission (app.assert_bo_permission: transfers and stock-takes use the existing permission, because they are stock
-- movements the way an adjustment is), and filters every read and write by the active shop. Outlets go through app.require_outlet
-- (they must belong to the shop and be active). Stock is written through app.post_bo_stock, one movement type per step:
--   send     transfer_out    -qty at the source, valued at the variant's cost that day
--   receive  transfer_in     +qty (as sent) at the destination, then transfer_loss -(sent - received) when short
--   cancel   transfer_return +qty at the source (only after it was sent)
-- Each step is one transaction, locks the transfer row first, and is safe to retry: the same request id gives back what the first
-- call did (`status: duplicate`).

-- ---------------------------------------------------------------------------
-- Helpers (nothing here is callable by the API roles)
-- ---------------------------------------------------------------------------
-- The next transfer number of a shop (see transfer_counters); a failed create gives its number back.
create function app.next_transfer_no(p_shop uuid) returns integer
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_no integer;
begin
  insert into transfer_counters (shop_id, last_no) values (p_shop, 1)
  on conflict (shop_id) do update set last_no = transfer_counters.last_no + 1
  returning last_no into v_no;
  return v_no;
end
$$;

create function app.transfer_label(p_no integer) returns text
language sql immutable set search_path = pg_catalog
as $$
  select 'TR-' || lpad(p_no::text, greatest(4, length(p_no::text)), '0')
$$;

-- The one place a transfer or a stock-take writes stock. The outlet is always named; the `stock` permission trigger on
-- stock_movements has already been satisfied by the RPC's own check.
create function app.post_bo_stock(
  p_shop uuid, p_outlet uuid, p_variant text, p_type text, p_qty integer, p_unit_cost_sen integer, p_key text, p_ref text, p_reason text
) returns text
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_id text := 'bo-' || gen_random_uuid()::text;
begin
  if p_outlet is null then
    raise exception 'rejected: outlet required';
  end if;
  insert into stock_movements (id, shop_id, outlet_id, device_id, variant_id, type, qty, unit_cost_sen, created_at, request_id, staff_id, ref_id, reason)
  values (v_id, p_shop, p_outlet, 'BO', p_variant, p_type, p_qty, p_unit_cost_sen, now(), p_key, 'BO', p_ref, nullif(p_reason, ''));
  return v_id;
end
$$;

-- What an outlet holds of a variant right now (the sum of its movements; reservations are not taken off).
create function app.outlet_on_hand(p_shop uuid, p_outlet uuid, p_variant text) returns bigint
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(sum(m.qty), 0)::bigint from stock_movements m where m.shop_id = p_shop and m.outlet_id = p_outlet and m.variant_id = p_variant
$$;

create function app.transfer_json(p_tr stock_transfers) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select jsonb_build_object('id', p_tr.id, 'transferNo', p_tr.transfer_no, 'label', app.transfer_label(p_tr.transfer_no), 'status', p_tr.status,
                            'version', p_tr.version, 'fromOutletId', p_tr.from_outlet_id, 'toOutletId', p_tr.to_outlet_id, 'lossSen', p_tr.loss_sen)
$$;

create function app.outlet_name(p_shop uuid, p_outlet uuid) returns text
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select o.name from outlets o where o.shop_id = p_shop and o.id = p_outlet
$$;

-- ---------------------------------------------------------------------------
-- Create, and edit while a draft
-- ---------------------------------------------------------------------------
-- p: { id? (edit), request_id (create), base_version? (edit), from_outlet_id, to_outlet_id, remark, lines: [{ variant_id, qty }] }
-- qty is in stock base units (grams for a weighed variant). Replaces all lines. A retried create gives back the same transfer.
create function bo_transfer_save(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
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
      return app.transfer_json(v_tr) || jsonb_build_object('duplicate', true);
    end if;
    insert into stock_transfers (shop_id, transfer_no, request_id, from_outlet_id, to_outlet_id, remark, created_by, created_by_label)
    values (v_shop, app.next_transfer_no(v_shop), v_req, v_from, v_to, v_remark, auth.uid(), app.user_label())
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
$$;

-- ---------------------------------------------------------------------------
-- Send: the goods leave the source outlet
-- ---------------------------------------------------------------------------
-- p: { id, request_id, confirm_insufficient?, base_version? }
-- More than the source has on hand is refused unless confirm_insufficient is true (then it is recorded on the transfer and the audit log).
create function bo_transfer_send(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_tr stock_transfers;
  v_req text;
  v_confirm boolean := false;
  l stock_transfer_lines;
  v_variant variants;
  v_on bigint;
  v_over integer;
  v_cost integer;
  v_move text;
  v_short text[] := '{}';
  v_any_over boolean := false;
  v_label text;
  v_from_name text;
  v_to_name text;
begin
  perform require_owner();
  perform app.assert_bo_permission('stock');
  if jsonb_typeof(p) is distinct from 'object' or app.po_uuid(p, 'id') is null then
    raise exception 'rejected: bad payload';
  end if;
  v_req := app.po_text(p, 'request_id', 80, true);
  if p -> 'confirm_insufficient' is not null and jsonb_typeof(p -> 'confirm_insufficient') <> 'null' then
    if jsonb_typeof(p -> 'confirm_insufficient') <> 'boolean' then
      raise exception 'rejected: bad payload';
    end if;
    v_confirm := (p ->> 'confirm_insufficient')::boolean;
  end if;
  select * into v_tr from stock_transfers where shop_id = v_shop and id = app.po_uuid(p, 'id') for update;
  if not found then
    raise exception 'rejected: unknown transfer';
  end if;
  if v_tr.send_request_id = v_req then
    return app.transfer_json(v_tr) || jsonb_build_object('status', 'duplicate', 'transferStatus', v_tr.status);
  end if;
  if v_tr.status <> 'draft' then
    raise exception 'rejected: only a draft can be sent';
  end if;
  if p -> 'base_version' is not null and jsonb_typeof(p -> 'base_version') <> 'null'
     and app.po_int(p, 'base_version', 1, 1000000000) <> v_tr.version then
    raise exception 'rejected: this transfer was changed by someone else; reload it';
  end if;
  if not exists (select 1 from outlets o where o.shop_id = v_shop and o.id = v_tr.from_outlet_id and o.active) then
    raise exception 'rejected: the outlet the goods come from is switched off';
  end if;
  if not exists (select 1 from outlets o where o.shop_id = v_shop and o.id = v_tr.to_outlet_id and o.active) then
    raise exception 'rejected: the outlet the goods go to is switched off';
  end if;
  if not exists (select 1 from stock_transfer_lines where shop_id = v_shop and transfer_id = v_tr.id) then
    raise exception 'rejected: add at least one item';
  end if;
  v_label := app.transfer_label(v_tr.transfer_no);
  v_from_name := app.outlet_name(v_shop, v_tr.from_outlet_id);
  v_to_name := app.outlet_name(v_shop, v_tr.to_outlet_id);
  -- Sends from one outlet are checked one at a time, so two of them cannot both pass the same on-hand check.
  perform pg_advisory_xact_lock(hashtextextended('transfer-send:' || v_shop::text || ':' || v_tr.from_outlet_id::text, 0));

  -- First pass: what the source holds. Nothing is written yet.
  for l in select * from stock_transfer_lines where shop_id = v_shop and transfer_id = v_tr.id order by line_no loop
    select * into v_variant from variants where shop_id = v_shop and id = l.variant_id;
    if not v_variant.active then
      raise exception 'rejected: % is switched off', l.description;
    end if;
    v_on := app.outlet_on_hand(v_shop, v_tr.from_outlet_id, l.variant_id);
    if l.qty > greatest(v_on, 0) then
      v_any_over := true;
      v_short := v_short || (l.description || ' (' || v_on || ' on hand, sending ' || l.qty || ')');
    end if;
  end loop;
  if v_any_over and not v_confirm then
    raise exception 'rejected: more than on hand at %: %. Confirm to send anyway', v_from_name, array_to_string(v_short, ', ');
  end if;

  -- Second pass: the stock leaves the source.
  for l in select * from stock_transfer_lines where shop_id = v_shop and transfer_id = v_tr.id order by line_no loop
    select * into v_variant from variants where shop_id = v_shop and id = l.variant_id;
    v_on := app.outlet_on_hand(v_shop, v_tr.from_outlet_id, l.variant_id);
    v_over := greatest(l.qty - greatest(v_on, 0), 0);
    v_cost := v_variant.cost_sen;
    v_move := app.post_bo_stock(v_shop, v_tr.from_outlet_id, l.variant_id, 'transfer_out', -l.qty, v_cost, 'tr-out:' || l.id::text,
                                v_tr.id::text, v_label || ' to ' || v_to_name);
    update stock_transfer_lines set unit_cost_sen = v_cost, over_qty = v_over, out_movement = v_move where shop_id = v_shop and id = l.id;
  end loop;

  update stock_transfers
     set status = 'sent', sent_at = now(), sent_by_label = app.user_label(), send_request_id = v_req, send_over_confirmed = v_any_over,
         version = version + 1, updated_at = now()
   where shop_id = v_shop and id = v_tr.id
   returning * into v_tr;
  perform app.audit_write(v_shop, 'stock_transfer.send', 'stock_transfer', v_tr.id::text, jsonb_build_object('status', 'draft'),
    jsonb_build_object('transfer', v_label, 'from', v_from_name, 'to', v_to_name,
                       'lines', (select count(*) from stock_transfer_lines where shop_id = v_shop and transfer_id = v_tr.id),
                       'over_confirmed', v_any_over, 'status', 'sent'));
  return app.transfer_json(v_tr) || jsonb_build_object('status', 'ok', 'transferStatus', v_tr.status, 'overConfirmed', v_any_over);
end
$$;

-- ---------------------------------------------------------------------------
-- Receive: the goods arrive at the destination (once; a shortage is written off)
-- ---------------------------------------------------------------------------
-- p: { id, request_id, note?, lines: [{ line_id, qty }] } with every line listed once; qty is what arrived, 0 up to what was sent.
-- Less than was sent: the difference is a transfer_loss movement at the destination, shown on the document. More than was sent is refused.
create function bo_transfer_receive(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_tr stock_transfers;
  v_req text;
  v_note text;
  v_lines jsonb;
  x jsonb;
  v_i integer;
  v_hash text;
  l stock_transfer_lines;
  v_seen uuid[] := '{}';
  v_plan jsonb := '[]'::jsonb;
  v_qty integer;
  v_short integer;
  v_in text;
  v_loss text;
  v_loss_sen bigint := 0;
  v_total_short integer := 0;
  v_label text;
  v_to_name text;
  v_cost bigint;
begin
  perform require_owner();
  perform app.assert_bo_permission('stock');
  if jsonb_typeof(p) is distinct from 'object' or app.po_uuid(p, 'id') is null then
    raise exception 'rejected: bad payload';
  end if;
  v_req := app.po_text(p, 'request_id', 80, true);
  v_note := app.po_text(p, 'note', 500);
  v_lines := p -> 'lines';
  if jsonb_typeof(v_lines) is distinct from 'array' or jsonb_array_length(v_lines) < 1 or jsonb_array_length(v_lines) > 200 then
    raise exception 'rejected: choose what arrived';
  end if;
  select * into v_tr from stock_transfers where shop_id = v_shop and id = app.po_uuid(p, 'id') for update;
  if not found then
    raise exception 'rejected: unknown transfer';
  end if;

  -- A fingerprint of what is being asked, the lines in a fixed order.
  select md5(v_tr.id::text || '|' || v_note || '|' ||
             coalesce((select jsonb_agg(jsonb_build_object('l', y ->> 'line_id', 'q', y -> 'qty') order by y ->> 'line_id')::text
                         from jsonb_array_elements(v_lines) y), ''))
    into v_hash;
  if v_tr.receive_request_id = v_req then
    if v_tr.receive_hash is distinct from v_hash then
      raise exception 'rejected: request id reused';
    end if;
    return app.transfer_json(v_tr) || jsonb_build_object('status', 'duplicate', 'transferStatus', v_tr.status);
  end if;
  if v_tr.status = 'received' then
    raise exception 'rejected: this transfer was already received';
  end if;
  if v_tr.status = 'cancelled' then
    raise exception 'rejected: a cancelled transfer cannot be received';
  end if;
  if v_tr.status = 'draft' then
    raise exception 'rejected: send the transfer before receiving it';
  end if;
  if not exists (select 1 from outlets o where o.shop_id = v_shop and o.id = v_tr.to_outlet_id and o.active) then
    raise exception 'rejected: the outlet the goods go to is switched off';
  end if;

  -- First pass: every line named once, none more than was sent. Nothing is written yet.
  for v_i in 0 .. jsonb_array_length(v_lines) - 1 loop
    x := v_lines -> v_i;
    if jsonb_typeof(x) is distinct from 'object' then
      raise exception 'rejected: bad payload';
    end if;
    l := null;
    select * into l from stock_transfer_lines where shop_id = v_shop and transfer_id = v_tr.id and id = app.po_uuid(x, 'line_id');
    if l.id is null then
      raise exception 'rejected: that item is not on this transfer';
    end if;
    if l.id = any (v_seen) then
      raise exception 'rejected: an item is listed twice';
    end if;
    v_seen := v_seen || l.id;
    v_qty := app.po_int(x, 'qty', 0, 10000000);
    if v_qty > l.qty then
      raise exception 'rejected: more than was sent: % (sent %, received %)', l.description, l.qty, v_qty;
    end if;
    v_plan := v_plan || jsonb_build_object('line', l.id, 'qty', v_qty);
  end loop;
  if cardinality(v_seen) <> (select count(*) from stock_transfer_lines where shop_id = v_shop and transfer_id = v_tr.id) then
    raise exception 'rejected: say how much of every item arrived';
  end if;

  v_label := app.transfer_label(v_tr.transfer_no);
  v_to_name := app.outlet_name(v_shop, v_tr.to_outlet_id);
  -- Second pass: the goods arrive as sent; what did not arrive is written off.
  for v_i in 0 .. jsonb_array_length(v_plan) - 1 loop
    x := v_plan -> v_i;
    select * into l from stock_transfer_lines where shop_id = v_shop and id = (x ->> 'line')::uuid;
    v_qty := (x ->> 'qty')::integer;
    v_short := l.qty - v_qty;
    v_in := app.post_bo_stock(v_shop, v_tr.to_outlet_id, l.variant_id, 'transfer_in', l.qty, l.unit_cost_sen, 'tr-in:' || l.id::text, v_tr.id::text,
                              v_label || ' received at ' || v_to_name);
    v_loss := null;
    if v_short > 0 then
      v_loss := app.post_bo_stock(v_shop, v_tr.to_outlet_id, l.variant_id, 'transfer_loss', -v_short, l.unit_cost_sen, 'tr-loss:' || l.id::text,
                                  v_tr.id::text, v_label || ' short on receipt');
      v_cost := app.movement_cost_sen(v_short, coalesce(l.unit_cost_sen, 0), l.sold_by);
      v_loss_sen := v_loss_sen + v_cost;
      v_total_short := v_total_short + 1;
    end if;
    update stock_transfer_lines set qty_received = v_qty, qty_short = v_short, in_movement = v_in, loss_movement = v_loss
     where shop_id = v_shop and id = l.id;
  end loop;

  update stock_transfers
     set status = 'received', received_at = now(), received_by_label = app.user_label(), receive_request_id = v_req, receive_hash = v_hash,
         receive_note = v_note, loss_sen = v_loss_sen, version = version + 1, updated_at = now()
   where shop_id = v_shop and id = v_tr.id
   returning * into v_tr;
  perform app.audit_write(v_shop, 'stock_transfer.receive', 'stock_transfer', v_tr.id::text, jsonb_build_object('status', 'sent'),
    jsonb_build_object('transfer', v_label, 'to', v_to_name, 'lines', jsonb_array_length(v_plan), 'short_lines', v_total_short,
                       'loss_sen', v_loss_sen, 'status', 'received'));
  return app.transfer_json(v_tr) || jsonb_build_object('status', 'ok', 'transferStatus', v_tr.status, 'shortLines', v_total_short);
end
$$;

-- ---------------------------------------------------------------------------
-- Cancel: a draft is dropped; a sent transfer is called back and the goods return to the source
-- ---------------------------------------------------------------------------
-- p: { id, request_id, reason? }. A received transfer cannot be cancelled.
create function bo_transfer_cancel(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_tr stock_transfers;
  v_req text;
  v_reason text;
  l stock_transfer_lines;
  v_was_sent boolean;
  v_move text;
  v_label text;
begin
  perform require_owner();
  perform app.assert_bo_permission('stock');
  if jsonb_typeof(p) is distinct from 'object' or app.po_uuid(p, 'id') is null then
    raise exception 'rejected: bad payload';
  end if;
  v_req := app.po_text(p, 'request_id', 80, true);
  v_reason := app.po_text(p, 'reason', 200);
  select * into v_tr from stock_transfers where shop_id = v_shop and id = app.po_uuid(p, 'id') for update;
  if not found then
    raise exception 'rejected: unknown transfer';
  end if;
  if v_tr.cancel_request_id = v_req then
    return app.transfer_json(v_tr) || jsonb_build_object('status', 'duplicate', 'transferStatus', v_tr.status);
  end if;
  if v_tr.status = 'cancelled' then
    raise exception 'rejected: this transfer was already cancelled';
  end if;
  if v_tr.status = 'received' then
    raise exception 'rejected: a received transfer cannot be cancelled';
  end if;
  v_was_sent := v_tr.status = 'sent';
  v_label := app.transfer_label(v_tr.transfer_no);
  if v_was_sent then
    if not exists (select 1 from outlets o where o.shop_id = v_shop and o.id = v_tr.from_outlet_id and o.active) then
      raise exception 'rejected: the outlet the goods come from is switched off; switch it on to take them back';
    end if;
    for l in select * from stock_transfer_lines where shop_id = v_shop and transfer_id = v_tr.id order by line_no loop
      v_move := app.post_bo_stock(v_shop, v_tr.from_outlet_id, l.variant_id, 'transfer_return', l.qty, l.unit_cost_sen, 'tr-return:' || l.id::text,
                                  v_tr.id::text, v_label || ' cancelled, goods returned');
      update stock_transfer_lines set return_movement = v_move where shop_id = v_shop and id = l.id;
    end loop;
  end if;
  update stock_transfers
     set status = 'cancelled', cancelled_at = now(), cancelled_by_label = app.user_label(), cancel_request_id = v_req, cancel_reason = v_reason,
         cancelled_after_send = v_was_sent, version = version + 1, updated_at = now()
   where shop_id = v_shop and id = v_tr.id
   returning * into v_tr;
  perform app.audit_write(v_shop, 'stock_transfer.cancel', 'stock_transfer', v_tr.id::text, jsonb_build_object('status', case when v_was_sent then 'sent' else 'draft' end),
    jsonb_build_object('transfer', v_label, 'reason', v_reason, 'goods_returned', v_was_sent, 'status', 'cancelled'));
  return app.transfer_json(v_tr) || jsonb_build_object('status', 'ok', 'transferStatus', v_tr.status, 'goodsReturned', v_was_sent);
end
$$;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
revoke all on function app.next_transfer_no(uuid), app.transfer_label(integer), app.post_bo_stock(uuid, uuid, text, text, integer, integer, text, text, text),
  app.outlet_on_hand(uuid, uuid, text), app.transfer_json(stock_transfers), app.outlet_name(uuid, uuid) from public, anon, authenticated;
revoke all on function bo_transfer_save(jsonb), bo_transfer_send(jsonb), bo_transfer_receive(jsonb), bo_transfer_cancel(jsonb) from public, anon, authenticated;
grant execute on function bo_transfer_save(jsonb), bo_transfer_send(jsonb), bo_transfer_receive(jsonb), bo_transfer_cancel(jsonb) to authenticated;

select app.apply_permission_gates();
