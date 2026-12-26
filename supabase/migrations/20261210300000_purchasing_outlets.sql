-- Outlets meet purchasing: a purchase order is delivered to one outlet, and receiving it adds stock to that outlet only.
--
-- purchase_orders.outlet_id is the "deliver to" outlet. Every receipt records the outlet its goods went to.
-- app.po_post_stock, the one place an order writes stock, takes the outlet and writes it on the movement.

-- ---------------------------------------------------------------------------
-- Columns: back-filled with the shop's default outlet, then NOT NULL with a composite foreign key.
-- (User triggers are off for the back-fill only: receipts are immutable by trigger, and this is not a change anyone should audit.)
-- ---------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array['purchase_orders', 'purchase_receipts'] loop
    execute format('alter table %I add column outlet_id uuid', t);
    execute format('alter table %I disable trigger user', t);
    execute format('update %I x set outlet_id = o.id from outlets o where o.shop_id = x.shop_id and o.is_default', t);
    execute format('alter table %I enable trigger user', t);
    execute format('alter table %I alter column outlet_id set not null', t);
    execute format('alter table %I add constraint %I foreign key (shop_id, outlet_id) references outlets (shop_id, id)', t, t || '_outlet_id_fkey');
  end loop;
end
$$;
create index purchase_orders_outlet_idx on purchase_orders (shop_id, outlet_id, status);
create index purchase_receipts_outlet_idx on purchase_receipts (shop_id, outlet_id);

-- Only a draft changes where it is delivered.
select app.patch_function_text('app.po_guard()'::regprocedure,
$f$or new.remark is distinct from old.remark or new.expected_date is distinct from old.expected_date) then$f$,
$f$or new.remark is distinct from old.remark or new.expected_date is distinct from old.expected_date
       or new.outlet_id is distinct from old.outlet_id) then$f$);

-- ---------------------------------------------------------------------------
-- Which outlet an order is delivered to: the one named (belongs to the shop, active); else the order's current one on an edit;
-- else the shop's default outlet. Naming the order's own current outlet again is always fine, even if it was switched off since.
-- ---------------------------------------------------------------------------
create function app.po_pick_outlet(p_shop uuid, p_current uuid, p_given text) returns uuid
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if p_given is null or btrim(p_given) = '' then
    return coalesce(p_current, app.default_outlet(p_shop));
  end if;
  if p_current is not null and lower(btrim(p_given)) = p_current::text then
    return p_current;
  end if;
  return app.require_outlet(p_shop, p_given);
end
$$;
revoke all on function app.po_pick_outlet(uuid, uuid, text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Orders: bo_po_save takes `outlet_id` (optional; default outlet on create, unchanged on an edit of a draft)
-- ---------------------------------------------------------------------------
select app.patch_function_text('public.bo_po_save(jsonb)'::regprocedure,
$f$    insert into purchase_orders (shop_id, po_no, request_id, supplier_id, reference, remark, expected_date, created_by, created_by_label)
    values (v_shop, app.next_po_no(v_shop), v_req, v_supplier, v_ref, v_remark, v_date, auth.uid(), app.user_label())$f$,
$f$    insert into purchase_orders (shop_id, po_no, request_id, supplier_id, reference, remark, expected_date, created_by, created_by_label, outlet_id)
    values (v_shop, app.next_po_no(v_shop), v_req, v_supplier, v_ref, v_remark, v_date, auth.uid(), app.user_label(),
            app.po_pick_outlet(v_shop, null, p ->> 'outlet_id'))$f$);
select app.patch_function_text('public.bo_po_save(jsonb)'::regprocedure,
$f$    update purchase_orders set supplier_id = v_supplier, reference = v_ref,$f$,
$f$    update purchase_orders set supplier_id = v_supplier, outlet_id = app.po_pick_outlet(v_shop, v_po.outlet_id, p ->> 'outlet_id'), reference = v_ref,$f$);

create or replace function app.po_json(p_po purchase_orders) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select jsonb_build_object('id', p_po.id, 'poNo', p_po.po_no, 'label', app.po_label(p_po.po_no), 'status', p_po.status,
                            'totalSen', p_po.total_sen, 'version', p_po.version, 'supplierId', p_po.supplier_id, 'outletId', p_po.outlet_id)
$$;

create or replace function app.receipt_json(p_rc purchase_receipts, p_status text, p_duplicate boolean) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select jsonb_build_object('status', case when p_duplicate then 'duplicate' else 'ok' end, 'receiptId', p_rc.id, 'receiptNo', p_rc.receipt_no,
                            'poId', p_rc.po_id, 'poStatus', p_status, 'totalSen', p_rc.total_sen, 'overConfirmed', p_rc.over_confirmed,
                            'outletId', p_rc.outlet_id)
$$;

-- ---------------------------------------------------------------------------
-- The one place an order writes stock: now it names the outlet. (The old signature is dropped so nothing can write without one.)
-- ---------------------------------------------------------------------------
drop function app.po_post_stock(uuid, text, integer, integer, text, text, text, text);
create function app.po_post_stock(
  p_shop uuid, p_outlet uuid, p_variant text, p_qty integer, p_unit_cost_sen integer, p_key text, p_ref text, p_supplier text, p_reason text
) returns text
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_id text := 'po-' || gen_random_uuid()::text;
begin
  if p_outlet is null then
    raise exception 'rejected: outlet required';
  end if;
  perform set_config('app.po_receiving', 'on', true);
  insert into stock_movements (id, shop_id, outlet_id, device_id, variant_id, type, qty, unit_cost_sen, created_at, request_id, staff_id, ref_id, supplier_name, reason)
  values (v_id, p_shop, p_outlet, 'BO', p_variant, 'supplier_in', p_qty, p_unit_cost_sen, now(), p_key, 'BO', p_ref, nullif(p_supplier, ''), nullif(p_reason, ''));
  perform set_config('app.po_receiving', 'off', true);
  return v_id;
end
$$;
revoke all on function app.po_post_stock(uuid, uuid, text, integer, integer, text, text, text, text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Receiving: the receipt records the order's outlet, which must still belong to the shop and be active; the stock goes there.
-- ---------------------------------------------------------------------------
select app.patch_function_text('public.bo_po_receive(jsonb)'::regprocedure,
$f$  insert into purchase_receipts (shop_id, po_id, receipt_no, request_id, payload_hash, received_by, received_by_label, note, total_sen, over_confirmed)
  values (v_shop, v_po.id, (select coalesce(max(r.receipt_no), 0) + 1 from purchase_receipts r where r.shop_id = v_shop and r.po_id = v_po.id),
          v_req, v_hash, auth.uid(), app.user_label(), v_note, v_total, cardinality(v_overs) > 0)$f$,
$f$  perform app.require_outlet(v_shop, v_po.outlet_id::text);
  insert into purchase_receipts (shop_id, po_id, receipt_no, request_id, payload_hash, received_by, received_by_label, note, total_sen, over_confirmed, outlet_id)
  values (v_shop, v_po.id, (select coalesce(max(r.receipt_no), 0) + 1 from purchase_receipts r where r.shop_id = v_shop and r.po_id = v_po.id),
          v_req, v_hash, auth.uid(), app.user_label(), v_note, v_total, cardinality(v_overs) > 0, v_po.outlet_id)$f$);
select app.patch_function_text('public.bo_po_receive(jsonb)'::regprocedure,
$f$app.po_post_stock(v_shop, l ->> 'variant',$f$,
$f$app.po_post_stock(v_shop, v_po.outlet_id, l ->> 'variant',$f$);

select app.apply_permission_gates();
select app.assert_permission_gates();
