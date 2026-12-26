-- Stock, purchasing and transfer reports for bo_report (20261224500000).
-- Quantities are in stock base units: pieces, or grams for a weighed variant ('unit' says which).

create index if not exists stock_takes_shop_posted_idx on stock_takes (shop_id, posted_at) where status = 'posted';
create index if not exists purchase_receipts_shop_received_idx on purchase_receipts (shop_id, received_at);

-- Stock as it is now (the dates are not used), per outlet. Made-to-order items hold no stock and are left out unless they have some.
create function app.report_stock_balance(p_shop uuid, p_from date, p_to date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select app.rep_rows(jsonb_agg(jsonb_build_object(
           'key', l.outlet_id::text || ':' || l.variant_id, 'outlet', l.outlet_name, 'item', l.item_name, 'variant', l.name,
           'sku', l.sku, 'unit', case when v.sold_by in ('kg', '100g') then 'g' else 'pcs' end,
           'onHand', l.on_hand, 'reserved', l.reserved, 'available', l.available,
           'low', case when l.low then 'Low' else '' end,
           'costSen', app.movement_cost_sen(greatest(l.on_hand, 0), v.cost_sen, v.sold_by))
         order by l.item_name, l.name, l.variant_id, l.outlet_name))
  from stock_levels_by_outlet l
  join variants v on v.id = l.variant_id and v.shop_id = p_shop
  where l.shop_id = p_shop and (p_outlet is null or l.outlet_id = p_outlet)
    and (l.on_hand <> 0 or l.reserved <> 0 or (l.active and not v.made_to_order))
$$;

-- What each item's stock did in the period, by kind of movement.
create function app.report_stock_movements(p_shop uuid, p_from date, p_to date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with a as (
    select variant_id,
           coalesce(sum(qty) filter (where type in ('supplier_in', 'baked_in')), 0)::bigint as received,
           coalesce(-sum(qty) filter (where type in ('sale', 'preorder_collect')), 0)::bigint as sold,
           coalesce(sum(qty) filter (where type = 'refund_return'), 0)::bigint as returned,
           coalesce(-sum(qty) filter (where type = 'disposal'), 0)::bigint as wasted,
           coalesce(sum(qty) filter (where type in ('markdown_in', 'markdown_out')), 0)::bigint as marked,
           coalesce(sum(qty) filter (where type = 'adjustment'), 0)::bigint as adjusted,
           coalesce(sum(qty) filter (where type in ('transfer_in', 'transfer_out', 'transfer_return')), 0)::bigint as transferred,
           coalesce(-sum(qty) filter (where type = 'transfer_loss'), 0)::bigint as lost,
           sum(qty)::bigint as change
    from stock_movements
    where shop_id = p_shop and created_at >= app.myt_start(p_from) and created_at < app.myt_start(p_to + 1)
      and (p_outlet is null or outlet_id = p_outlet)
    group by variant_id
  )
  select app.rep_rows(jsonb_agg(jsonb_build_object(
           'key', a.variant_id, 'item', i.name, 'variant', v.name,
           'unit', case when v.sold_by in ('kg', '100g') then 'g' else 'pcs' end,
           'received', a.received, 'sold', a.sold, 'returned', a.returned, 'wasted', a.wasted, 'marked', a.marked,
           'adjusted', a.adjusted, 'transferred', a.transferred, 'lost', a.lost, 'change', a.change)
         order by i.name, v.name, a.variant_id))
  from a
  join variants v on v.id = a.variant_id and v.shop_id = p_shop
  join items i on i.id = v.item_id and i.shop_id = p_shop
$$;

-- Goods that went for nothing: thrown away, lost between outlets, and stock-take shortages. Wastage plus transfer loss is the
-- daily report's wastage. Valued at the cost on the movement, or the item's cost now when it has none.
create function app.report_wastage(p_shop uuid, p_from date, p_to date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with m as (
    select m.variant_id, m.qty, m.unit_cost_sen,
           case when m.type = 'disposal' then 'Wastage' when m.type = 'transfer_loss' then 'Lost in transfer'
                else 'Stock-take shortage' end as kind
    from stock_movements m
    where m.shop_id = p_shop and m.created_at >= app.myt_start(p_from) and m.created_at < app.myt_start(p_to + 1)
      and (p_outlet is null or m.outlet_id = p_outlet)
      and (m.type in ('disposal', 'transfer_loss')
           or (m.type = 'adjustment' and m.qty < 0
               and exists (select 1 from stock_take_lines t where t.shop_id = p_shop and t.stocktake_id::text = m.ref_id
                             and t.variant_id = m.variant_id)))
  ),
  a as (
    select m.variant_id, m.kind, i.name as item, v.name as variant,
           case when v.sold_by in ('kg', '100g') then 'g' else 'pcs' end as unit,
           -sum(m.qty)::bigint as qty,
           sum(abs(app.movement_cost_sen(m.qty, coalesce(m.unit_cost_sen, v.cost_sen), v.sold_by)))::bigint as cost
    from m
    join variants v on v.id = m.variant_id and v.shop_id = p_shop
    join items i on i.id = v.item_id and i.shop_id = p_shop
    group by m.variant_id, m.kind, i.name, v.name, v.sold_by
  )
  select app.rep_rows(jsonb_agg(jsonb_build_object(
           'key', variant_id || ':' || kind, 'item', item, 'variant', variant, 'kind', kind, 'unit', unit, 'qty', qty, 'costSen', cost)
         order by cost desc, item, variant, variant_id, kind))
  from a
$$;

create function app.report_stocktake_variance(p_shop uuid, p_from date, p_to date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with a as (
    select t.take_no, t.posted_at, t.outlet_id, l.id, l.description, l.sold_by, l.expected_qty, l.counted_qty, l.variance_qty,
           app.movement_cost_sen(l.variance_qty, l.unit_cost_sen, l.sold_by) as value, l.note
    from stock_takes t
    join stock_take_lines l on l.shop_id = p_shop and l.stocktake_id = t.id
    where t.shop_id = p_shop and t.status = 'posted' and t.posted_at >= app.myt_start(p_from) and t.posted_at < app.myt_start(p_to + 1)
      and (p_outlet is null or t.outlet_id = p_outlet) and coalesce(l.variance_qty, 0) <> 0
  ),
  n as (select count(*) as n, coalesce(sum(value), 0)::bigint as value from a),
  page as (select * from a order by posted_at desc, take_no desc, description, id limit 1000)
  select jsonb_build_object(
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
               'date', to_char(p.posted_at at time zone 'Asia/Kuala_Lumpur', 'YYYY-MM-DD'),
               'take', app.stocktake_label(p.take_no), 'outlet', o.name, 'item', p.description,
               'unit', case when p.sold_by in ('kg', '100g') then 'g' else 'pcs' end,
               'expected', p.expected_qty, 'counted', p.counted_qty, 'variance', p.variance_qty, 'valueSen', p.value, 'note', p.note)
             order by p.posted_at desc, p.take_no desc, p.description, p.id)
      from page p left join outlets o on o.shop_id = p_shop and o.id = p.outlet_id), '[]'::jsonb),
    'count', n.n, 'truncated', n.n > 1000, 'limit', 1000,
    'totals', jsonb_build_object('valueSen', n.value))
  from n
$$;

-- Transfers made in the period; with an outlet, those from or to it.
create function app.report_transfers(p_shop uuid, p_from date, p_to date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with a as (
    select t.* from stock_transfers t
    where t.shop_id = p_shop and t.created_at >= app.myt_start(p_from) and t.created_at < app.myt_start(p_to + 1)
      and (p_outlet is null or t.from_outlet_id = p_outlet or t.to_outlet_id = p_outlet)
  ),
  n as (select count(*) as n, coalesce(sum(loss_sen), 0)::bigint as loss from a),
  page as (select * from a order by created_at desc, transfer_no desc limit 1000)
  select jsonb_build_object(
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
               'date', to_char(p.created_at at time zone 'Asia/Kuala_Lumpur', 'YYYY-MM-DD'),
               'transfer', app.transfer_label(p.transfer_no), 'from', f.name, 'to', o.name, 'status', initcap(p.status),
               'sent', q.sent, 'received', q.received, 'short', q.short, 'lossSen', p.loss_sen)
             order by p.created_at desc, p.transfer_no desc)
      from page p
      left join outlets f on f.shop_id = p_shop and f.id = p.from_outlet_id
      left join outlets o on o.shop_id = p_shop and o.id = p.to_outlet_id
      cross join lateral (
        -- A draft, or a cancelled transfer never sent, has sent nothing yet.
        select case when p.sent_at is null then 0 else coalesce(sum(l.qty), 0) end::bigint as sent,
               coalesce(sum(l.qty_received), 0)::bigint as received, coalesce(sum(l.qty_short), 0)::bigint as short
        from stock_transfer_lines l where l.shop_id = p_shop and l.transfer_id = p.id
      ) q), '[]'::jsonb),
    'count', n.n, 'truncated', n.n > 1000, 'limit', 1000,
    'totals', jsonb_build_object('lossSen', n.loss))
  from n
$$;

create function app.report_purchase_orders(p_shop uuid, p_from date, p_to date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with a as (
    select o.* from purchase_orders o
    where o.shop_id = p_shop and o.created_at >= app.myt_start(p_from) and o.created_at < app.myt_start(p_to + 1)
      and (p_outlet is null or o.outlet_id = p_outlet)
  ),
  n as (select count(*) as n, coalesce(sum(total_sen), 0)::bigint as total from a),
  page as (select * from a order by created_at desc, po_no desc limit 1000)
  select jsonb_build_object(
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
               'date', to_char(p.created_at at time zone 'Asia/Kuala_Lumpur', 'YYYY-MM-DD'),
               'po', app.po_label(p.po_no), 'supplier', s.name, 'outlet', o.name,
               'status', initcap(replace(p.status, '_', ' ')), 'orderedSen', p.total_sen,
               'receivedSen', coalesce((select sum(r.total_sen) from purchase_receipts r where r.shop_id = p_shop and r.po_id = p.id), 0))
             order by p.created_at desc, p.po_no desc)
      from page p
      left join suppliers s on s.shop_id = p_shop and s.id = p.supplier_id
      left join outlets o on o.shop_id = p_shop and o.id = p.outlet_id), '[]'::jsonb),
    'count', n.n, 'truncated', n.n > 1000, 'limit', 1000,
    'totals', jsonb_build_object('orderedSen', n.total))
  from n
$$;

create function app.report_receipts(p_shop uuid, p_from date, p_to date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with a as (
    select r.* from purchase_receipts r
    where r.shop_id = p_shop and r.received_at >= app.myt_start(p_from) and r.received_at < app.myt_start(p_to + 1)
      and (p_outlet is null or r.outlet_id = p_outlet)
  ),
  n as (select count(*) as n, coalesce(sum(total_sen), 0)::bigint as total from a),
  page as (select * from a order by received_at desc, id limit 1000)
  select jsonb_build_object(
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
               'date', to_char(p.received_at at time zone 'Asia/Kuala_Lumpur', 'YYYY-MM-DD'),
               'po', app.po_label(po.po_no) || ' / ' || p.receipt_no, 'supplier', s.name, 'outlet', o.name,
               'receivedBy', p.received_by_label, 'note', p.note, 'receivedSen', p.total_sen)
             order by p.received_at desc, p.id)
      from page p
      join purchase_orders po on po.shop_id = p_shop and po.id = p.po_id
      left join suppliers s on s.shop_id = p_shop and s.id = po.supplier_id
      left join outlets o on o.shop_id = p_shop and o.id = p.outlet_id), '[]'::jsonb),
    'count', n.n, 'truncated', n.n > 1000, 'limit', 1000,
    'totals', jsonb_build_object('receivedSen', n.total))
  from n
$$;

-- What was received from each supplier in the period.
create function app.report_supplier_spend(p_shop uuid, p_from date, p_to date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with a as (
    select po.supplier_id, count(*) as deliveries, count(distinct r.po_id) as orders, sum(r.total_sen)::bigint as total
    from purchase_receipts r
    join purchase_orders po on po.shop_id = p_shop and po.id = r.po_id
    where r.shop_id = p_shop and r.received_at >= app.myt_start(p_from) and r.received_at < app.myt_start(p_to + 1)
      and (p_outlet is null or r.outlet_id = p_outlet)
    group by po.supplier_id
  )
  select app.rep_rows(jsonb_agg(jsonb_build_object(
           'key', a.supplier_id, 'supplier', s.name, 'orders', a.orders, 'deliveries', a.deliveries, 'receivedSen', a.total)
         order by a.total desc, s.name, a.supplier_id))
  from a left join suppliers s on s.shop_id = p_shop and s.id = a.supplier_id
$$;

revoke all on function app.report_stock_balance(uuid, date, date, uuid), app.report_stock_movements(uuid, date, date, uuid),
  app.report_wastage(uuid, date, date, uuid), app.report_stocktake_variance(uuid, date, date, uuid),
  app.report_transfers(uuid, date, date, uuid), app.report_purchase_orders(uuid, date, date, uuid),
  app.report_receipts(uuid, date, date, uuid), app.report_supplier_spend(uuid, date, date, uuid)
  from public, anon, authenticated;
