-- The back-office RPCs for suppliers and purchase orders (receiving is the next migration).
--
-- Every RPC runs as the function owner, checks the caller is an owner or manager of the active shop (require_owner), holds the
-- `purchasing` permission (app.assert_bo_permission), and filters every read and write by the active shop. All amounts are integer
-- sen, worked out here: a line total is the quantity times the cost as one amount, rounded half up once (a weighed line: grams
-- times cost per kg / 1000; app.movement_cost_sen).

-- ---------------------------------------------------------------------------
-- Small helpers (nothing here is callable by the API roles)
-- ---------------------------------------------------------------------------
-- A text field of a payload: '' when absent or null, trimmed, at most p_max long; p_required refuses blank.
create function app.po_text(p jsonb, p_key text, p_max integer, p_required boolean default false) returns text
language plpgsql immutable set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_t text;
begin
  if p -> p_key is null or jsonb_typeof(p -> p_key) = 'null' then
    v_t := '';
  elsif jsonb_typeof(p -> p_key) <> 'string' then
    raise exception 'rejected: bad payload';
  else
    v_t := btrim(p ->> p_key);
  end if;
  if p_required and v_t = '' then
    raise exception 'rejected: % required', replace(p_key, '_', ' ');
  end if;
  if char_length(v_t) > p_max then
    raise exception 'rejected: % is too long', replace(p_key, '_', ' ');
  end if;
  return v_t;
end
$$;

-- A uuid held in a payload field, or null when absent; anything else is a bad payload.
create function app.po_uuid(p jsonb, p_key text) returns uuid
language plpgsql immutable set search_path = pg_catalog, public, pg_temp
as $$
begin
  if p -> p_key is null or jsonb_typeof(p -> p_key) = 'null' then
    return null;
  end if;
  if jsonb_typeof(p -> p_key) <> 'string' then
    raise exception 'rejected: bad payload';
  end if;
  return (p ->> p_key)::uuid;
exception when invalid_text_representation then
  raise exception 'rejected: bad payload';
end
$$;

-- An integer of a payload field within [p_min, p_max]; absent or null gives p_default (or a bad payload when that is null).
create function app.po_int(p jsonb, p_key text, p_min bigint, p_max bigint, p_default bigint default null) returns bigint
language plpgsql immutable set search_path = pg_catalog, public, pg_temp
as $$
begin
  if p -> p_key is null or jsonb_typeof(p -> p_key) = 'null' then
    if p_default is null then
      raise exception 'rejected: bad payload';
    end if;
    return p_default;
  end if;
  if not is_int(p -> p_key) or length(p ->> p_key) > 15 or (p ->> p_key)::bigint < p_min or (p ->> p_key)::bigint > p_max then
    raise exception 'rejected: bad payload';
  end if;
  return (p ->> p_key)::bigint;
end
$$;

-- The next purchase order number of a shop (see po_counters).
create function app.next_po_no(p_shop uuid) returns integer
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_no integer;
begin
  insert into po_counters (shop_id, last_no) values (p_shop, 1)
  on conflict (shop_id) do update set last_no = po_counters.last_no + 1
  returning last_no into v_no;
  return v_no;
end
$$;

-- "PO-0001" (the number is padded to four digits and grows beyond that).
create function app.po_label(p_no integer) returns text
language sql immutable set search_path = pg_catalog
as $$
  select 'PO-' || lpad(p_no::text, greatest(4, length(p_no::text)), '0')
$$;

create function app.user_label() returns text
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce((select u.email from auth.users u where u.id = auth.uid()), '')
$$;

-- The order as the back office shows it (header only).
create function app.po_json(p_po purchase_orders) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select jsonb_build_object('id', p_po.id, 'poNo', p_po.po_no, 'label', app.po_label(p_po.po_no), 'status', p_po.status,
                            'totalSen', p_po.total_sen, 'version', p_po.version, 'supplierId', p_po.supplier_id)
$$;

-- ---------------------------------------------------------------------------
-- Suppliers
-- ---------------------------------------------------------------------------
create function bo_supplier_save(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_id uuid;
  v_name text;
  v_contact text;
  v_phone text;
  v_email text;
  v_address text;
  v_notes text;
  v_active boolean;
  v_old suppliers;
begin
  perform require_owner();
  perform app.assert_bo_permission('purchasing');
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  v_id := app.po_uuid(p, 'id');
  v_name := app.po_text(p, 'name', 120, true);
  v_contact := app.po_text(p, 'contact_person', 120);
  v_phone := app.po_text(p, 'phone', 40);
  v_email := app.po_text(p, 'email', 200);
  v_address := app.po_text(p, 'address', 500);
  v_notes := app.po_text(p, 'notes', 1000);
  if v_email <> '' and v_email !~ '^[^@[:space:]]+@[^@[:space:]]+$' then
    raise exception 'rejected: email does not look right';
  end if;
  if p -> 'active' is not null and jsonb_typeof(p -> 'active') not in ('boolean', 'null') then
    raise exception 'rejected: bad payload';
  end if;
  if v_id is not null then
    select * into v_old from suppliers where shop_id = v_shop and id = v_id for update;
    -- (ids are global: an id that belongs to another shop is not ours to create)
    if v_old.id is null and exists (select 1 from suppliers where id = v_id) then
      raise exception 'rejected: unknown supplier';
    end if;
  end if;
  begin
    if v_old.id is not null then
      v_active := coalesce((p ->> 'active')::boolean, v_old.active);
      update suppliers set name = v_name, contact_person = v_contact, phone = v_phone, email = v_email, address = v_address,
                           notes = v_notes, active = v_active, updated_at = now()
       where shop_id = v_shop and id = v_id;
    else
      v_active := coalesce((p ->> 'active')::boolean, true);
      insert into suppliers (id, shop_id, name, contact_person, phone, email, address, notes, active)
      values (coalesce(v_id, gen_random_uuid()), v_shop, v_name, v_contact, v_phone, v_email, v_address, v_notes, v_active)
      returning id into v_id;
    end if;
  exception when unique_violation then
    raise exception 'rejected: a supplier with that name already exists';
  end;
  return jsonb_build_object('id', v_id, 'active', v_active);
end
$$;

-- A supplier nobody ordered from can be deleted; one with orders is deactivated instead.
create function bo_supplier_delete(p_id uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
begin
  perform require_owner();
  perform app.assert_bo_permission('purchasing');
  perform 1 from suppliers where shop_id = v_shop and id = p_id for update;
  if not found then
    raise exception 'rejected: unknown supplier';
  end if;
  if exists (select 1 from purchase_orders where shop_id = v_shop and supplier_id = p_id) then
    raise exception 'rejected: this supplier has purchase orders; switch it off instead';
  end if;
  delete from suppliers where shop_id = v_shop and id = p_id;
end
$$;

-- ---------------------------------------------------------------------------
-- Purchase orders: create, and edit while a draft
-- ---------------------------------------------------------------------------
-- p: { id? (edit), request_id (create), base_version? (edit), supplier_id, reference, remark, expected_date, lines: [{ variant_id, qty, unit_cost_sen }] }
-- Replaces all lines. Returns the order header; a repeated request_id gives the order it already made ({ duplicate: true }).
create function bo_po_save(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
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
      return app.po_json(v_po) || jsonb_build_object('duplicate', true);
    end if;
    if not v_sup.active then
      raise exception 'rejected: that supplier is switched off';
    end if;
    insert into purchase_orders (shop_id, po_no, request_id, supplier_id, reference, remark, expected_date, created_by, created_by_label)
    values (v_shop, app.next_po_no(v_shop), v_req, v_supplier, v_ref, v_remark, v_date, auth.uid(), app.user_label())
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
    update purchase_orders set supplier_id = v_supplier, reference = v_ref, remark = v_remark, expected_date = v_date,
                               version = version + 1, updated_at = now()
     where shop_id = v_shop and id = v_po.id
     returning * into v_po;
    delete from purchase_order_lines where shop_id = v_shop and po_id = v_po.id;
  end if;

  for v_i in 0 .. jsonb_array_length(v_lines) - 1 loop
    l := v_lines -> v_i;
    if jsonb_typeof(l) is distinct from 'object' or jsonb_typeof(l -> 'variant_id') is distinct from 'string' then
      raise exception 'rejected: bad payload';
    end if;
    v_qty := app.po_int(l, 'qty', 1, 10000000);
    v_cost := app.po_int(l, 'unit_cost_sen', 0, 100000000);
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
$$;

-- ---------------------------------------------------------------------------
-- Purchase orders: send, cancel, close short
-- ---------------------------------------------------------------------------
-- p: { id, action: 'send' | 'cancel' | 'close_short', reason?, base_version? }
create function bo_po_transition(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_po purchase_orders;
  v_action text;
  v_reason text;
  v_to text;
  v_audit text;
begin
  perform require_owner();
  perform app.assert_bo_permission('purchasing');
  if jsonb_typeof(p) is distinct from 'object' or app.po_uuid(p, 'id') is null or jsonb_typeof(p -> 'action') is distinct from 'string' then
    raise exception 'rejected: bad payload';
  end if;
  v_action := p ->> 'action';
  v_reason := app.po_text(p, 'reason', 200);
  select * into v_po from purchase_orders where shop_id = v_shop and id = app.po_uuid(p, 'id') for update;
  if not found then
    raise exception 'rejected: unknown purchase order';
  end if;
  if p -> 'base_version' is not null and jsonb_typeof(p -> 'base_version') <> 'null'
     and app.po_int(p, 'base_version', 1, 1000000000) <> v_po.version then
    raise exception 'rejected: this purchase order was changed by someone else; reload it';
  end if;

  if v_action = 'send' then
    if v_po.status <> 'draft' then
      raise exception 'rejected: only a draft can be sent';
    end if;
    if not exists (select 1 from purchase_order_lines where shop_id = v_shop and po_id = v_po.id) then
      raise exception 'rejected: add at least one item';
    end if;
    update purchase_orders set status = 'sent', sent_at = now(), version = version + 1, updated_at = now()
     where shop_id = v_shop and id = v_po.id returning * into v_po;
    v_audit := 'purchase_order.send';
  elsif v_action = 'cancel' then
    if v_po.status = 'partly_received' or exists (select 1 from purchase_receipts where shop_id = v_shop and po_id = v_po.id) then
      raise exception 'rejected: goods have been received on this order; close it short instead';
    end if;
    if v_po.status not in ('draft', 'sent') then
      raise exception 'rejected: a % order cannot be cancelled', replace(v_po.status, '_', ' ');
    end if;
    update purchase_orders set status = 'cancelled', cancelled_at = now(), cancel_reason = v_reason, version = version + 1, updated_at = now()
     where shop_id = v_shop and id = v_po.id returning * into v_po;
    v_audit := 'purchase_order.cancel';
  elsif v_action = 'close_short' then
    if v_po.status <> 'partly_received' then
      raise exception 'rejected: only a partly received order can be closed short';
    end if;
    update purchase_orders set status = 'received', closed_short = true, closed_at = now(), close_reason = v_reason, version = version + 1, updated_at = now()
     where shop_id = v_shop and id = v_po.id returning * into v_po;
    v_audit := 'purchase_order.close_short';
  else
    raise exception 'rejected: bad payload';
  end if;
  perform app.audit_write(v_shop, v_audit, 'purchase_order', v_po.id::text, null,
    jsonb_build_object('po', app.po_label(v_po.po_no), 'status', v_po.status, 'reason', v_reason));
  return app.po_json(v_po);
end
$$;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
revoke all on function app.po_text(jsonb, text, integer, boolean), app.po_uuid(jsonb, text), app.po_int(jsonb, text, bigint, bigint, bigint),
  app.next_po_no(uuid), app.po_label(integer), app.user_label(), app.po_json(purchase_orders) from public, anon, authenticated;
revoke all on function bo_supplier_save(jsonb), bo_supplier_delete(uuid), bo_po_save(jsonb), bo_po_transition(jsonb) from public, anon, authenticated;
grant execute on function bo_supplier_save(jsonb), bo_supplier_delete(uuid), bo_po_save(jsonb), bo_po_transition(jsonb) to authenticated;

select app.apply_permission_gates();
