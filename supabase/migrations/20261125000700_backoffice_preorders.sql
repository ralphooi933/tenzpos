-- Pre-orders entered, edited and cancelled from the back office.
-- Device id BO owns these rows. A tablet may update a back-office pre-order (ready, collected), so
-- begin_action accepts device_id 'BO' for the pre-order being updated (p.preorder.id) and for its
-- own sale; every other ownership check stays strict (a tablet cannot refund a back-office sale).

-- begin_action again: only the ownership checks differ from the first version.
create or replace function begin_action(p jsonb, p_kind text) returns jsonb
language plpgsql set search_path = public, pg_temp
as $$
declare
  v_dev text := require_device();
  v_id uuid;
  a sync_actions;
  k text;
  v jsonb;
  e jsonb;
begin
  if coalesce(p->>'action_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'rejected: bad payload';
  end if;
  v_id := (p->>'action_id')::uuid;
  -- Serialises concurrent pushes of one action, so a racing replay sees the first one's row.
  perform pg_advisory_xact_lock(7420002, hashtext(v_id::text));
  select * into a from sync_actions where action_id = v_id for update;
  if found then
    if a.payload_hash = md5(p::text) and a.kind = p_kind and a.device_id = v_dev then
      -- Only an 'ok' becomes 'duplicate'; a stored 'conflict' (or 'duplicate') replays as is,
      -- so a client whose response was lost still learns of the conflict.
      if a.result->>'status' = 'ok' then
        return jsonb_set(a.result, '{status}', '"duplicate"');
      end if;
      return a.result;
    end if;
    raise exception 'rejected: id reused';
  end if;

  for k, v in select key, value from jsonb_each(p) where key <> 'action_id' loop
    if jsonb_typeof(v) = 'object' then
      if (v->>'device_id') is distinct from v_dev then
        raise exception 'rejected: wrong device';
      end if;
    elsif jsonb_typeof(v) = 'array' then
      for e in select value from jsonb_array_elements(v) loop
        if jsonb_typeof(e) <> 'object' or (e->>'device_id') is distinct from v_dev then
          raise exception 'rejected: wrong device';
        end if;
      end loop;
    end if;
  end loop;

  if exists (
    select 1 from shifts
    where id in (p->'sale'->>'shift_id', p->'refund'->>'shift_id', p->'movement'->>'shift_id', p->'shift'->>'id')
      and device_id <> v_dev
  ) or exists (
    -- A refund is only ever the tablet's own sale. A pre-order may point at a back-office sale
    -- only when it is that sale's own existing back-office pre-order.
    select 1 from sales
    where id = p->'refund'->>'sale_id' and device_id <> v_dev
  ) or exists (
    select 1 from sales s
    where s.id = p->'preorder'->>'sale_id' and s.device_id <> v_dev
      and not (s.device_id = 'BO' and exists (
        select 1 from preorders o
        where o.id = p->'preorder'->>'id' and o.device_id = 'BO' and o.sale_id = s.id
      ))
  ) or exists (
    select 1 from preorders where id = p->'sale'->>'preorder_id' and device_id <> v_dev
  ) or exists (
    select 1 from preorders where id = p->'preorder'->>'id' and device_id not in (v_dev, 'BO')
  ) then
    raise exception 'rejected: wrong device';
  end if;
  return null;
end
$$;

-- sync_push_preorder again: on a back-office pre-order the
-- tablet's lines, sale_id, created_at and staff_id are ignored (the server's stay).
create or replace function sync_push_preorder(p jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_dev text;
  v_dup jsonb;
  v_new preorders;
  v_old preorders;
  v_result jsonb;
begin
  perform require_device();
  v_dev := require_device();
  v_dup := begin_action(p, 'preorder');
  if v_dup is not null then
    return v_dup;
  end if;

  if jsonb_typeof(p->'preorder') is distinct from 'object'
     or jsonb_typeof(coalesce(p->'movements', '[]')) <> 'array' then
    raise exception 'rejected: bad payload';
  end if;
  v_new := jsonb_populate_record(null::preorders, p->'preorder');
  v_new.cancel_reason := coalesce(v_new.cancel_reason, '');
  if btrim(coalesce(v_new.phone, '')) = '' then
    raise exception 'rejected: phone required';
  end if;
  -- Stock leaves only on collect.
  if jsonb_array_length(coalesce(p->'movements', '[]')) > 0 and v_new.status <> 'collected' then
    raise exception 'rejected: bad payload';
  end if;
  select * into v_old from preorders where id = v_new.id for update;
  if found and v_old.device_id = 'BO' then
    -- A tablet only moves a back-office order along: what was sold, the payment and who took it
    -- stay as the owner entered them.
    v_new.lines := v_old.lines;
    v_new.sale_id := v_old.sale_id;
    v_new.created_at := v_old.created_at;
    v_new.staff_id := v_old.staff_id;
  end if;
  -- Cancelling an unpaid order is logged against the cashier, who must be an active staff member.
  if v_new.sale_id is null and v_new.status = 'cancelled'
     and not exists (select 1 from staff where id = v_new.cancelled_by and active) then
    raise exception 'rejected: bad staff';
  end if;
  if not found then
    -- A new id may already be cancelled or collected (the tablet can merge an order's queued changes into one push).
    if v_new.sale_id is null then
      -- Not paid: priced lines frozen at key-in, and no sale. It can be collected only by a sale.
      if v_new.status = 'collected' then
        raise exception 'rejected: bad payload';
      end if;
      perform check_frozen_lines(v_new.frozen_lines, v_new.due_sen);
    else
      if not exists (select 1 from sales where id = v_new.sale_id) then
        raise exception 'rejected: sale missing';
      end if;
      v_new.frozen_lines := null;
      v_new.due_sen := null;
    end if;
    insert into preorders select v_new.*;
    perform insert_movements(p->'movements', array['preorder_collect'], v_new.id);
    if v_new.sale_id is null and v_new.status = 'cancelled' then
      perform raise_unpaid_cancel_flag(v_dev, v_new);
    end if;
    v_result := jsonb_build_object('status', 'ok', 'server', null);
  elsif v_new.version = v_old.version + 1 and preorder_moves_forward(v_old.status, v_new.status) then
    if v_old.sale_id is not null and v_new.sale_id is null then
      raise exception 'rejected: bad payload';
    end if;
    if v_new.sale_id is null then
      -- Still not paid: what was sold and what is due stay as keyed in, and only a sale collects it.
      if v_new.status = 'collected' then
        raise exception 'rejected: bad payload';
      end if;
      v_new.lines := v_old.lines;
      v_new.frozen_lines := v_old.frozen_lines;
      v_new.due_sen := v_old.due_sen;
    else
      if v_new.sale_id is distinct from v_old.sale_id
         and not exists (select 1 from sales where id = v_new.sale_id) then
        raise exception 'rejected: sale missing';
      end if;
      v_new.frozen_lines := null;
      v_new.due_sen := null;
    end if;
    update preorders set
      customer_name = v_new.customer_name,
      phone = v_new.phone,
      pickup_at = v_new.pickup_at,
      notes = v_new.notes,
      status = v_new.status,
      lines = v_new.lines,
      sale_id = v_new.sale_id,
      version = v_new.version,
      created_at = v_new.created_at,
      updated_at = v_new.updated_at,
      staff_id = v_new.staff_id,
      frozen_lines = v_new.frozen_lines,
      due_sen = v_new.due_sen,
      cancel_reason = v_new.cancel_reason,
      cancelled_by = v_new.cancelled_by,
      cancelled_at = v_new.cancelled_at
    where id = v_new.id;
    perform insert_movements(p->'movements', array['preorder_collect'], v_new.id);
    if v_old.sale_id is null and v_new.sale_id is null and v_new.status = 'cancelled' then
      perform raise_unpaid_cancel_flag(v_dev, v_new);
    end if;
    v_result := jsonb_build_object('status', 'ok', 'server', null);
  elsif v_new.version = v_old.version and v_old.status = 'collected' and v_new.status = 'collected'
        and v_new.sale_id is not distinct from v_old.sale_id then
    -- Collect & pay already marked it collected when its sale arrived: nothing left to apply.
    v_result := jsonb_build_object('status', 'duplicate', 'server', null);
  elsif v_new.version <= v_old.version and v_new is not distinct from v_old then
    v_result := jsonb_build_object('status', 'duplicate', 'server', null);
  else
    -- Stale or backwards: the server row stands, and the owner is told.
    insert into owner_flags (kind, device_id, record_id, detail)
    values ('preorder_conflict', v_dev, v_old.id,
            jsonb_build_object('local', p->'preorder', 'server', to_jsonb(v_old)));
    v_result := jsonb_build_object('status', 'conflict', 'server', to_jsonb(v_old));
  end if;

  return finish_action(p, 'preorder', v_result);
exception
  when unique_violation then
    raise exception 'rejected: id reused';
  when foreign_key_violation then
    raise exception 'rejected: bad payload';
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$$;

-- An ISO instant with an explicit offset (Z or +HH:MM), as the browser sends it; null otherwise.
-- A date that does not exist (30 Feb) raises a data exception, which the callers turn into
-- 'rejected: bad payload'.
create function preorder_ts(p_text text) returns timestamptz
language sql stable set search_path = public, pg_temp
as $$
  select case
    when p_text ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$' then p_text::timestamptz
  end
$$;

-- The owner takes a pre-order and its payment from the back office.
-- p = { request_id, staff_id, preorder: { id, customer_name, phone, pickup_at, notes,
--       lines: [{ variant_id, qty, item_name, variant_name, unit_cost_sen }] },
--       sale: { id, created_at, payment_method, tendered_sen, change_sen, subtotal_sen,
--       promotion_discount_sen, voucher_discount_sen, manual_discount_sen, sst_sen,
--       total_before_rounding_sen, rounding_adjustment_sen, total_sen, applied_promotion_ids,
--       cart_promotion_id, manual_discount_reasons }, sale_lines: [<sale_lines columns>] }.
-- The server sets device BO, no shift, source 'preorder', no voucher, and the receipt number
-- (BO- and the next six-digit number). Sale line i must be pre-order line i (same variant and qty).
-- The stored pre-order line carries the cost of its sale line. A replay by request_id returns
-- { status: 'duplicate', preorderId, receiptNo } and writes nothing.
create function bo_create_preorder(p jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_req text;
  v_staff text;
  pre jsonb;
  s jsonb;
  sls jsonb;
  v_id text;
  v_name text;
  v_phone text;
  v_notes text;
  v_pickup timestamptz;
  v_created timestamptz;
  v_n integer;
  i integer;
  pl jsonb;
  sl jsonb;
  v_lines jsonb := '[]'::jsonb;
  v_sls jsonb := '[]'::jsonb;
  v_prior sales;
  v_seq integer;
  v_receipt text;
begin
  perform require_owner();
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  v_staff := p ->> 'staff_id';
  if not is_active_owner_staff(v_staff) then
    raise exception 'rejected: approver not owner';
  end if;
  v_req := p ->> 'request_id';
  pre := p -> 'preorder';
  s := p -> 'sale';
  sls := p -> 'sale_lines';
  if jsonb_typeof(p -> 'request_id') is distinct from 'string' or btrim(v_req) = ''
     or jsonb_typeof(pre) is distinct from 'object' or jsonb_typeof(s) is distinct from 'object'
     or jsonb_typeof(sls) is distinct from 'array' or jsonb_typeof(pre -> 'lines') is distinct from 'array' then
    raise exception 'rejected: bad payload';
  end if;

  -- One creation per request id at a time, so a racing replay sees the first one's rows.
  perform pg_advisory_xact_lock(7420003, hashtext(v_req));
  select * into v_prior from sales where request_id = v_req;
  if found then
    if v_prior.device_id = 'BO' and v_prior.source = 'preorder' and v_prior.preorder_id is not null then
      return jsonb_build_object('status', 'duplicate', 'preorderId', v_prior.preorder_id, 'receiptNo', v_prior.receipt_no);
    end if;
    raise exception 'rejected: id reused';
  end if;

  v_id := pre ->> 'id';
  if jsonb_typeof(pre -> 'id') is distinct from 'string' or btrim(v_id) = ''
     or jsonb_typeof(s -> 'id') is distinct from 'string' or btrim(s ->> 'id') = ''
     or jsonb_typeof(pre -> 'customer_name') is distinct from 'string' or btrim(pre ->> 'customer_name') = ''
     or coalesce(jsonb_typeof(pre -> 'phone'), 'string') not in ('string', 'null')
     or coalesce(jsonb_typeof(pre -> 'notes'), 'string') not in ('string', 'null')
     or jsonb_array_length(pre -> 'lines') < 1 then
    raise exception 'rejected: bad payload';
  end if;
  v_name := btrim(pre ->> 'customer_name');
  v_phone := btrim(coalesce(pre ->> 'phone', ''));
  if v_phone = '' then
    raise exception 'rejected: phone required';
  end if;
  v_notes := btrim(coalesce(pre ->> 'notes', ''));
  v_pickup := preorder_ts(pre ->> 'pickup_at');
  v_created := preorder_ts(s ->> 'created_at');
  if v_pickup is null or v_created is null then
    raise exception 'rejected: bad payload';
  end if;

  v_n := jsonb_array_length(pre -> 'lines');
  if jsonb_array_length(sls) <> v_n then
    raise exception 'rejected: lines mismatch';
  end if;
  for i in 0 .. v_n - 1 loop
    pl := pre -> 'lines' -> i;
    sl := sls -> i;
    if jsonb_typeof(pl) is distinct from 'object' or jsonb_typeof(sl) is distinct from 'object'
       or jsonb_typeof(pl -> 'variant_id') is distinct from 'string'
       or jsonb_typeof(pl -> 'item_name') is distinct from 'string'
       or jsonb_typeof(pl -> 'variant_name') is distinct from 'string'
       or not is_int(pl -> 'qty') or (pl ->> 'qty')::bigint < 1
       or jsonb_typeof(sl -> 'id') is distinct from 'string' or btrim(sl ->> 'id') = ''
       or not is_int(sl -> 'unit_cost_sen') or (sl ->> 'unit_cost_sen')::bigint < 0 then
      raise exception 'rejected: bad payload';
    end if;
    if (sl ->> 'variant_id') is distinct from (pl ->> 'variant_id')
       or (sl ->> 'qty') is distinct from (pl ->> 'qty') then
      raise exception 'rejected: lines mismatch';
    end if;
    if not exists (select 1 from variants where id = pl ->> 'variant_id') then
      raise exception 'rejected: unknown variant';
    end if;
    v_lines := v_lines || jsonb_build_object(
      'variant_id', pl ->> 'variant_id',
      'qty', (pl ->> 'qty')::integer,
      'item_name', pl ->> 'item_name',
      'variant_name', pl ->> 'variant_name',
      'unit_cost_sen', (sl ->> 'unit_cost_sen')::integer);
    v_sls := v_sls || (sl || jsonb_build_object('device_id', 'BO', 'sale_id', s ->> 'id', 'line_index', i));
  end loop;

  perform check_sale_totals(s, v_sls);
  -- The order carries no voucher, so a voucher discount has nothing to stand on.
  if (s ->> 'voucher_discount_sen')::bigint <> 0 then
    raise exception 'rejected: bad totals';
  end if;

  insert into device_receipt_seq (device_id, max_seq) values ('BO', 1)
  on conflict (device_id) do update set max_seq = device_receipt_seq.max_seq + 1
  returning max_seq into v_seq;
  v_receipt := 'BO-' || lpad(v_seq::text, greatest(6, length(v_seq::text)), '0');

  insert into sales
  select * from jsonb_populate_record(null::sales, s || jsonb_build_object(
    'device_id', 'BO', 'shift_id', null, 'source', 'preorder', 'preorder_id', v_id,
    'voucher_code', null, 'voucher_status', 'none', 'status', 'completed',
    'request_id', v_req, 'receipt_no', v_receipt, 'staff_id', v_staff, 'created_at', v_created));
  insert into sale_lines select * from jsonb_populate_recordset(null::sale_lines, v_sls);
  insert into preorders (id, device_id, customer_name, phone, pickup_at, notes, status, lines, sale_id,
                         version, created_at, updated_at, staff_id)
  values (v_id, 'BO', v_name, v_phone, v_pickup, v_notes, 'open', v_lines, s ->> 'id', 1, now(), now(), v_staff);

  return jsonb_build_object('status', 'ok', 'preorderId', v_id, 'receiptNo', v_receipt);
exception
  when unique_violation then
    raise exception 'rejected: id reused';
  when foreign_key_violation then
    raise exception 'rejected: bad payload';
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$$;

-- The owner edits a pre-order from the back office, on the same version rule as the tablet:
-- p = { id, base_version, staff_id, patch: { customer_name?, phone?, pickup_at?, notes?, status? } }.
-- A base_version that is not the row's version returns { status: 'conflict', server: <row> } and
-- writes nothing. A collected or cancelled order is closed. status may be ready or collected and
-- must move forward; collecting writes one preorder_collect movement per line, at the cost of the
-- sale line at the same position. Lines and payment cannot be patched.
create function bo_update_preorder(p jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_staff text;
  v_id text;
  v_patch jsonb;
  k text;
  old preorders;
  new preorders;
  v_status text;
  v_pickup timestamptz;
  l jsonb;
  i integer;
  v_cost integer;
begin
  perform require_owner();
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  v_staff := p ->> 'staff_id';
  if not is_active_owner_staff(v_staff) then
    raise exception 'rejected: approver not owner';
  end if;
  v_id := p ->> 'id';
  v_patch := p -> 'patch';
  if jsonb_typeof(p -> 'id') is distinct from 'string' or not is_int(p -> 'base_version')
     or jsonb_typeof(v_patch) is distinct from 'object' or v_patch = '{}'::jsonb then
    raise exception 'rejected: bad payload';
  end if;
  for k in select jsonb_object_keys(v_patch) loop
    if k not in ('customer_name', 'phone', 'pickup_at', 'notes', 'status') then
      raise exception 'rejected: bad payload';
    end if;
  end loop;
  if v_patch ? 'customer_name'
     and (jsonb_typeof(v_patch -> 'customer_name') is distinct from 'string' or btrim(v_patch ->> 'customer_name') = '') then
    raise exception 'rejected: bad payload';
  end if;
  if (v_patch ? 'phone' and jsonb_typeof(v_patch -> 'phone') is distinct from 'string')
     or (v_patch ? 'notes' and jsonb_typeof(v_patch -> 'notes') is distinct from 'string') then
    raise exception 'rejected: bad payload';
  end if;
  if v_patch ? 'pickup_at' then
    v_pickup := preorder_ts(v_patch ->> 'pickup_at');
    if v_pickup is null then
      raise exception 'rejected: bad payload';
    end if;
  end if;

  select * into old from preorders where id = v_id for update;
  if not found then
    raise exception 'rejected: not found';
  end if;
  if (p ->> 'base_version')::bigint <> old.version then
    return jsonb_build_object('status', 'conflict', 'server', to_jsonb(old));
  end if;
  if old.status in ('collected', 'cancelled') then
    raise exception 'rejected: order closed';
  end if;
  if v_patch ? 'status' then
    v_status := v_patch ->> 'status';
    if jsonb_typeof(v_patch -> 'status') is distinct from 'string'
       or v_status not in ('ready', 'collected') or not preorder_moves_forward(old.status, v_status) then
      raise exception 'rejected: bad status';
    end if;
    -- An unpaid order is collected only by the sale that pays it (Collect & pay on a tablet).
    if v_status = 'collected' and old.sale_id is null then
      raise exception 'rejected: bad status';
    end if;
  end if;

  update preorders set
    customer_name = case when v_patch ? 'customer_name' then btrim(v_patch ->> 'customer_name') else customer_name end,
    phone = case when v_patch ? 'phone' then btrim(v_patch ->> 'phone') else phone end,
    notes = case when v_patch ? 'notes' then btrim(v_patch ->> 'notes') else notes end,
    pickup_at = coalesce(v_pickup, pickup_at),
    status = coalesce(v_status, status),
    version = old.version + 1,
    updated_at = now()
  where id = v_id
  returning * into new;

  if v_status = 'collected' then
    for i in 0 .. jsonb_array_length(old.lines) - 1 loop
      l := old.lines -> i;
      select sl.unit_cost_sen into v_cost from sale_lines sl
      where sl.sale_id = old.sale_id and sl.line_index = i and sl.variant_id = l ->> 'variant_id';
      if not found then
        v_cost := coalesce((l ->> 'unit_cost_sen')::integer, (select cost_sen from variants where id = l ->> 'variant_id'));
      end if;
      insert into stock_movements (id, device_id, variant_id, type, qty, unit_cost_sen, created_at,
                                   request_id, staff_id, ref_id)
      values (gen_random_uuid()::text, 'BO', l ->> 'variant_id', 'preorder_collect', -(l ->> 'qty')::integer,
              v_cost, now(), null, v_staff, old.id);
    end loop;
  end if;

  return jsonb_build_object('status', 'ok', 'version', new.version);
exception
  when foreign_key_violation then
    raise exception 'rejected: bad payload';
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$$;

-- The owner cancels an open or ready pre-order. An unpaid one (no sale) is cancelled with no refund,
-- the owner is flagged (unpaid_order_cancelled), and method is optional. A paid one has its whole sale refunded:
-- p = { id, base_version, request_id, staff_id, reason, method }. method is the sale's payment
-- method or cash. One refund (device BO, no shift, not a void) with a refund line per sale line;
-- no stock movement, since stock never left. Cash on a cash sale pays exactly the sale's total;
-- cash on another sale rounds to 5 sen; any other method is not rounded. A replay by request_id
-- returns { status: 'duplicate' }; a stale version returns { status: 'conflict', server: <row> }.
create function bo_cancel_preorder(p jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_staff text;
  v_id text;
  v_req text;
  v_reason text;
  v_method text;
  old preorders;
  v_new preorders;
  v_sale sales;
  v_ref refunds;
  v_tbr bigint;
  v_total bigint;
  v_adj bigint;
  v_rid text;
begin
  perform require_owner();
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  v_staff := p ->> 'staff_id';
  if not is_active_owner_staff(v_staff) then
    raise exception 'rejected: approver not owner';
  end if;
  v_id := p ->> 'id';
  v_req := p ->> 'request_id';
  if jsonb_typeof(p -> 'id') is distinct from 'string' or not is_int(p -> 'base_version')
     or jsonb_typeof(p -> 'request_id') is distinct from 'string' or btrim(v_req) = '' then
    raise exception 'rejected: bad payload';
  end if;
  v_reason := btrim(coalesce(p ->> 'reason', ''));
  if coalesce(jsonb_typeof(p -> 'reason'), 'string') <> 'string' then
    raise exception 'rejected: reason required';
  end if;
  v_method := p ->> 'method';
  if p ? 'method' and (jsonb_typeof(p -> 'method') is distinct from 'string'
                       or v_method not in ('cash', 'duitnow', 'tng', 'card')) then
    raise exception 'rejected: bad method';
  end if;

  select * into old from preorders where id = v_id for update;
  if not found then
    raise exception 'rejected: not found';
  end if;
  select * into v_ref from refunds where request_id = v_req;
  if found then
    if v_ref.device_id = 'BO' and v_ref.sale_id = old.sale_id then
      return jsonb_build_object('status', 'duplicate');
    end if;
    raise exception 'rejected: id reused';
  end if;
  if (p ->> 'base_version')::bigint <> old.version then
    return jsonb_build_object('status', 'conflict', 'server', to_jsonb(old));
  end if;
  if old.status not in ('open', 'ready') then
    raise exception 'rejected: order closed';
  end if;
  if old.sale_id is null then
    update preorders set status = 'cancelled', cancel_reason = v_reason, cancelled_by = v_staff,
                         cancelled_at = now(), version = old.version + 1, updated_at = now()
    where id = v_id returning * into v_new;
    perform raise_unpaid_cancel_flag('BO', v_new);
    return jsonb_build_object('status', 'ok', 'refundId', null, 'totalSen', 0);
  end if;
  if v_method is null then
    raise exception 'rejected: bad method';
  end if;
  -- A refund needs a reason; an unpaid cancel (above) does not.
  if v_reason = '' then
    raise exception 'rejected: reason required';
  end if;

  select * into v_sale from sales where id = old.sale_id for update;
  if not found then
    raise exception 'rejected: sale missing';
  end if;
  if v_method <> 'cash' and v_method <> v_sale.payment_method then
    raise exception 'rejected: bad method';
  end if;
  if exists (
    select 1 from refund_lines rl join sale_lines sl on sl.id = rl.sale_line_id where sl.sale_id = v_sale.id
  ) then
    raise exception 'rejected: over-refund';
  end if;
  select sum(net_sen::bigint + sst_sen::bigint) into v_tbr from sale_lines where sale_id = v_sale.id;
  if v_tbr is null then
    raise exception 'rejected: sale missing';
  end if;
  if v_method = 'cash' then
    if v_sale.payment_method = 'cash' then
      v_total := v_sale.total_sen; -- the refund that empties a cash sale pays what the sale took
    else
      v_total := ((v_tbr + 2) / 5) * 5;
    end if;
  else
    v_total := v_tbr;
  end if;
  v_adj := v_total - v_tbr;

  v_rid := gen_random_uuid()::text;
  insert into refunds (id, device_id, request_id, sale_id, shift_id, staff_id, approved_by, reason, method,
                       is_void, total_before_rounding_sen, rounding_adjustment_sen, total_sen, created_at)
  values (v_rid, 'BO', v_req, v_sale.id, null, v_staff, v_staff, v_reason, v_method,
          false, v_tbr, v_adj, v_total, now());
  insert into refund_lines (refund_id, device_id, sale_line_id, qty, net_sen, sst_sen, cost_sen, restock)
  select v_rid, 'BO', sl.id, sl.qty, sl.net_sen, sl.sst_sen, sl.unit_cost_sen * sl.qty, false
  from sale_lines sl where sl.sale_id = v_sale.id;
  update preorders set status = 'cancelled', cancel_reason = v_reason, cancelled_by = v_staff, cancelled_at = now(),
    version = old.version + 1, updated_at = now() where id = v_id;

  return jsonb_build_object('status', 'ok', 'refundId', v_rid, 'totalSen', v_total);
exception
  when unique_violation then
    raise exception 'rejected: id reused';
  when foreign_key_violation then
    raise exception 'rejected: bad payload';
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$$;

revoke execute on function preorder_ts(text) from public, anon, authenticated;
revoke execute on function bo_create_preorder(jsonb), bo_update_preorder(jsonb), bo_cancel_preorder(jsonb)
  from public, anon;
grant execute on function bo_create_preorder(jsonb), bo_update_preorder(jsonb), bo_cancel_preorder(jsonb)
  to authenticated;
