-- The stock view, the owner's stock adjustment, and adjustments reaching tablets.

-- One row per variant: what is on hand (every movement), what open pre-orders hold, and what is
-- left to sell. Reserved counts the lines of open or ready pre-orders, as the tablet does: a paid
-- order always, an unpaid one only while its pickup date (MYT) is today or later.
-- security_invoker: the caller's own row level security applies, so only the owner sees rows.
create view stock_levels with (security_invoker = true) as
select
  v.id as variant_id,
  i.name as item_name,
  v.name,
  v.sku,
  v.active,
  coalesce(m.on_hand, 0)::integer as on_hand,
  coalesce(r.reserved, 0)::integer as reserved,
  (coalesce(m.on_hand, 0) - coalesce(r.reserved, 0))::integer as available,
  v.low_stock_threshold,
  (coalesce(m.on_hand, 0) - coalesce(r.reserved, 0)) <= v.low_stock_threshold as low
from variants v
join items i on i.id = v.item_id
left join (
  select variant_id, sum(qty) as on_hand from stock_movements group by variant_id
) m on m.variant_id = v.id
left join (
  select l ->> 'variant_id' as variant_id, sum((l ->> 'qty')::integer) as reserved
  from preorders p, jsonb_array_elements(p.lines) l
  where p.status in ('open', 'ready')
    and (p.sale_id is not null
         or (p.pickup_at at time zone 'Asia/Kuala_Lumpur')::date >= (now() at time zone 'Asia/Kuala_Lumpur')::date)
  group by l ->> 'variant_id'
) r on r.variant_id = v.id
order by i.name, v.name, v.id;

revoke all on stock_levels from public, anon, authenticated;
grant select on stock_levels to authenticated;

-- Only owner adjustments are in the change log: every other movement is pushed by a tablet that
-- already has it. A deleted adjustment is logged too, so tablets drop it.
create trigger stock_movements_log_ins after insert on stock_movements
  for each row when (new.type = 'adjustment') execute function log_change();
create trigger stock_movements_log_del after delete on stock_movements
  for each row when (old.type = 'adjustment') execute function log_change();

-- The owner corrects stock after a count. p = { id, request_id, variant_id, qty (signed, not 0),
-- reason, staff_id, expected_on_hand (optional) }. A tablet cannot push an adjustment (sync_push_stock
-- refuses the type); this is the only way one is made. Replaying a request_id writes nothing.
-- expected_on_hand, when given, must equal the current on-hand ("count to" screens send it), so a
-- sale between the count and the save is not silently overwritten.
create function bo_adjust_stock(p jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_id text;
  v_req text;
  v_reason text;
  v_qty bigint;
  v_on_hand bigint;
  v_done integer;
begin
  perform require_owner();
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  if not is_active_owner_staff(p ->> 'staff_id') then
    raise exception 'rejected: approver not owner';
  end if;
  v_reason := btrim(coalesce(p ->> 'reason', ''));
  if jsonb_typeof(p -> 'reason') is distinct from 'string' or v_reason = '' then
    raise exception 'rejected: reason required';
  end if;
  v_id := p ->> 'id';
  v_req := p ->> 'request_id';
  if jsonb_typeof(p -> 'id') is distinct from 'string' or btrim(v_id) = ''
     or jsonb_typeof(p -> 'request_id') is distinct from 'string' or btrim(v_req) = '' then
    raise exception 'rejected: bad payload';
  end if;
  if jsonb_typeof(p -> 'variant_id') is distinct from 'string'
     or not exists (select 1 from variants where id = p ->> 'variant_id') then
    raise exception 'rejected: unknown variant';
  end if;
  if not is_int(p -> 'qty') or length(p ->> 'qty') > 7 then
    raise exception 'rejected: bad quantity';
  end if;
  v_qty := (p ->> 'qty')::bigint;
  if v_qty = 0 or abs(v_qty) > 100000 then
    raise exception 'rejected: bad quantity';
  end if;
  if p ? 'expected_on_hand' and jsonb_typeof(p -> 'expected_on_hand') <> 'null'
     and not is_int(p -> 'expected_on_hand') then
    raise exception 'rejected: bad payload';
  end if;

  -- One adjustment at a time per variant, so the on-hand check and the insert agree.
  perform 1 from variants where id = p ->> 'variant_id' for update;

  if exists (select 1 from stock_movements where request_id = v_req) then
    return jsonb_build_object('status', 'duplicate');
  end if;
  if exists (select 1 from stock_movements where id = v_id) then
    raise exception 'rejected: id reused';
  end if;

  select coalesce(sum(qty), 0) into v_on_hand from stock_movements where variant_id = p ->> 'variant_id';
  if p ? 'expected_on_hand' and jsonb_typeof(p -> 'expected_on_hand') = 'number'
     and (p ->> 'expected_on_hand')::bigint <> v_on_hand then
    raise exception 'rejected: stock changed';
  end if;

  insert into stock_movements (id, device_id, variant_id, type, qty, unit_cost_sen, created_at,
                               request_id, staff_id, reason)
  values (v_id, 'BO', p ->> 'variant_id', 'adjustment', v_qty::integer, null, now(),
          v_req, p ->> 'staff_id', v_reason);
  return jsonb_build_object('status', 'ok', 'onHand', v_on_hand + v_qty);
end
$$;

revoke execute on function bo_adjust_stock(jsonb) from public, anon;
grant execute on function bo_adjust_stock(jsonb) to authenticated;

-- Returns the changes after p_after as { changes, cursor, hasMore }. At most p_limit change_log
-- rows are read (capped at 1000); within that page only the highest seq per (table, id) is kept,
-- and its row is read as it is now, so op is 'delete' when the row no longer exists.
-- The cursor is the highest seq read, or p_after when nothing is new.
create or replace function sync_pull(p_after bigint, p_limit int default 500) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_limit int := least(greatest(coalesce(p_limit, 500), 1), 1000);
  v_after bigint := coalesce(p_after, 0);
  v_cursor bigint;
  v_has_more boolean;
  r record;
  v_row jsonb;
  v_changes jsonb := '[]'::jsonb;
begin
  perform require_device();

  -- Find the page's last seq. The extra row (limit + 1) tells whether another page follows.
  select count(*) > v_limit, coalesce(max(seq) filter (where n <= v_limit), v_after)
  into v_has_more, v_cursor
  from (select seq, row_number() over (order by seq) as n
        from (select seq from change_log where seq > v_after order by seq limit v_limit + 1) c) numbered;

  for r in
    select l.seq, l.table_name, l.row_id
    from (select c.*, row_number() over (partition by c.table_name, c.row_id order by c.seq desc) as rn
          from change_log c where c.seq > v_after and c.seq <= v_cursor) l
    where l.rn = 1
    order by l.seq
  loop
    -- A table this version does not sync (a newer migration's) is skipped, not an error: an
    -- error here would stop every pull for good. The cursor still moves past it.
    if r.table_name not in ('categories', 'items', 'variants', 'promotions', 'vouchers',
                            'staff', 'settings', 'preorders', 'stock_movements', 'history_purges') then
      continue;
    end if;
    execute format('select to_jsonb(t) from public.%I t where t.id = $1', r.table_name)
      into v_row using r.row_id;
    v_changes := v_changes || jsonb_build_object(
      'seq', r.seq,
      'table', r.table_name,
      'id', r.row_id,
      'op', case when v_row is null then 'delete' else 'upsert' end,
      'row', v_row);
  end loop;

  return jsonb_build_object('changes', v_changes, 'cursor', v_cursor, 'hasMore', v_has_more);
end
$$;
