-- The report library's dispatcher and the sales, discount, refund, void and tax reports.
--
-- One client-facing function, bo_report(report, from, to, outlet), behind the 'reports' permission. It runs the private function
-- app.report_<report>; the fixed list of reports is exactly the app.report_* functions of the report library migrations (the helpers are app.rep_*, so nothing
-- else in app has that prefix). Days are Malaysia days, a run is at most 366 days, and every query filters by shop.
--
-- Money follows the figures the shop already sees, so the totals agree:
--   * "net" is what the daily report calls net (sales_summary_core): every sale of the period, voided ones included, minus every
--     refund of the period, voids included;
--   * "bills" and "bill total" are what the dashboard calls them: completed sales only; its refunds leave voids out.
-- In the breakdowns by hour, staff and order type a void is taken off the hour, staff member and order type of the sale it undoes.

create index if not exists refunds_shop_created_idx on refunds (shop_id, created_at);

create function app.myt_start(p_date date) returns timestamptz
language sql stable set search_path = pg_catalog, public, pg_temp
as $$ select p_date::timestamp at time zone 'Asia/Kuala_Lumpur' $$;

create function public.bo_report(p_report text, p_from date, p_to date, p_outlet uuid default null) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_result jsonb;
begin
  perform require_owner();
  perform app.assert_bo_permission('reports');
  perform app.assert_outlet(v_shop, p_outlet);
  if p_report is null or p_report !~ '^[a-z_]{1,40}$'
     or to_regprocedure('app.report_' || p_report || '(uuid,date,date,uuid)') is null then
    raise exception 'rejected: unknown report';
  end if;
  if p_from is null or p_to is null or p_to < p_from then
    raise exception 'rejected: bad range';
  end if;
  if p_to - p_from > 365 then
    raise exception 'rejected: a report covers at most 366 days';
  end if;
  execute format('select app.%I($1, $2, $3, $4)', 'report_' || p_report) into v_result using v_shop, p_from, p_to, p_outlet;
  return v_result;
end
$$;
revoke all on function public.bo_report(text, date, date, uuid) from public, anon, authenticated;
grant execute on function public.bo_report(text, date, date, uuid) to authenticated;

-- {rows: [...]} from a set of rows, in the order given.
create function app.rep_rows(p jsonb) returns jsonb
language sql immutable set search_path = pg_catalog, public, pg_temp
as $$ select jsonb_build_object('rows', coalesce(p, '[]'::jsonb)) $$;

-- Every sale and refund of the period as signed money events.
--   sale events:   total is what was paid; completed = 1 when the sale was not voided.
--   refund events: total is negative; a void takes the hour, staff and order type of the sale it undoes.
create function app.rep_events(p_shop uuid, p_from date, p_to date, p_outlet uuid)
returns table (kind text, d date, h integer, method text, staff_id text, order_type text, outlet_id uuid,
               status text, is_void boolean, total bigint)
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select 'sale', s.business_date, extract(hour from s.created_at at time zone 'Asia/Kuala_Lumpur')::integer,
         s.payment_method, s.staff_id, s.order_type, s.outlet_id, s.status, false, s.total_sen::bigint
  from sales s
  where s.shop_id = p_shop and s.business_date between p_from and p_to and (p_outlet is null or s.outlet_id = p_outlet)
  union all
  select 'refund', (r.created_at at time zone 'Asia/Kuala_Lumpur')::date,
         extract(hour from (case when r.is_void then s.created_at else r.created_at end) at time zone 'Asia/Kuala_Lumpur')::integer,
         r.method, case when r.is_void then s.staff_id else r.staff_id end, s.order_type, r.outlet_id,
         s.status, r.is_void, -r.total_sen::bigint
  from refunds r join sales s on s.id = r.sale_id and s.shop_id = p_shop
  where r.shop_id = p_shop and r.created_at >= app.myt_start(p_from) and r.created_at < app.myt_start(p_to + 1)
    and (p_outlet is null or r.outlet_id = p_outlet)
$$;

-- Every sold line of the period, and every refunded one as a negative, with the figures sales_summary_core adds up.
create function app.rep_lines(p_shop uuid, p_from date, p_to date, p_outlet uuid)
returns table (variant_id text, item_name text, variant_name text, qty bigint, net bigint, sst bigint, cost bigint,
               weight_g numeric, taxed boolean)
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select l.variant_id, l.item_name, l.variant_name, l.qty::bigint, l.net_sen::bigint, l.sst_sen::bigint,
         l.unit_cost_sen::bigint * l.qty, coalesce(l.weight_g, 0)::numeric, l.sst_rate_bp > 0
  from sales s join sale_lines l on l.sale_id = s.id and l.shop_id = p_shop
  where s.shop_id = p_shop and s.business_date between p_from and p_to and (p_outlet is null or s.outlet_id = p_outlet)
  union all
  select l.variant_id, l.item_name, l.variant_name, -rl.qty::bigint, -rl.net_sen::bigint, -rl.sst_sen::bigint,
         -rl.cost_sen::bigint, -coalesce(l.weight_g::numeric * rl.qty / l.qty, 0), l.sst_rate_bp > 0
  from refunds r
  join refund_lines rl on rl.refund_id = r.id and rl.shop_id = p_shop
  join sale_lines l on l.id = rl.sale_line_id and l.shop_id = p_shop
  where r.shop_id = p_shop and r.created_at >= app.myt_start(p_from) and r.created_at < app.myt_start(p_to + 1)
    and (p_outlet is null or r.outlet_id = p_outlet)
$$;

-- One row per day. Net, revenue, cost, profit, SST, service charge and rounding are the daily report's own figures.
create function app.report_sales_summary(p_shop uuid, p_from date, p_to date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with core as (
    select e from jsonb_array_elements(sales_summary_core(p_shop, p_from, p_to, p_outlet)) e
  ),
  ev as (
    select d,
           count(*) filter (where kind = 'sale' and status = 'completed') as bills,
           coalesce(sum(total) filter (where kind = 'sale' and status = 'completed'), 0)::bigint as bill_total,
           count(*) filter (where kind = 'sale' and status <> 'completed') as voids,
           count(*) filter (where kind = 'refund' and not is_void and status = 'completed') as refunds,
           coalesce(-sum(total) filter (where kind = 'refund' and not is_void and status = 'completed'), 0)::bigint as refunded
    from app.rep_events(p_shop, p_from, p_to, p_outlet) group by d
  ),
  disc as (
    select business_date as d,
           sum(promotion_discount_sen + voucher_discount_sen + manual_discount_sen)::bigint as discount
    from sales where shop_id = p_shop and business_date between p_from and p_to and status = 'completed'
      and (p_outlet is null or outlet_id = p_outlet)
    group by 1
  )
  select app.rep_rows(jsonb_agg(jsonb_build_object(
           'date', c.e ->> 'date',
           'bills', coalesce(ev.bills, 0), 'billTotalSen', coalesce(ev.bill_total, 0),
           'avgBillSen', case when coalesce(ev.bills, 0) = 0 then 0 else round(ev.bill_total::numeric / ev.bills)::bigint end,
           'discountSen', coalesce(disc.discount, 0),
           'voids', coalesce(ev.voids, 0),
           'refunds', coalesce(ev.refunds, 0), 'refundedSen', coalesce(ev.refunded, 0),
           'netSen', (c.e ->> 'netSen')::bigint,
           'sstSen', (c.e ->> 'sstSen')::bigint,
           'serviceChargeSen', coalesce((c.e ->> 'serviceChargeSen')::bigint, 0),
           'roundingSen', (c.e ->> 'roundingSen')::bigint,
           'revenueSen', (c.e ->> 'revenueSen')::bigint,
           'costSen', (c.e ->> 'costSen')::bigint,
           'profitSen', (c.e ->> 'profitSen')::bigint)
         order by c.e ->> 'date'))
  from core c
  left join ev on ev.d = (c.e ->> 'date')::date
  left join disc on disc.d = (c.e ->> 'date')::date
$$;

-- One row per item variant: quantity (and weight for weighed items), sales before SST, cost and profit.
create function app.report_sales_by_item(p_shop uuid, p_from date, p_to date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with agg as (
    select variant_id, max(item_name) as item_name, max(variant_name) as variant_name, sum(qty)::bigint as qty,
           sum(weight_g) as weight_g, sum(net)::bigint as net, sum(sst)::bigint as sst, sum(cost)::bigint as cost
    from app.rep_lines(p_shop, p_from, p_to, p_outlet)
    group by variant_id
    having sum(qty) <> 0 or sum(net) <> 0 or sum(cost) <> 0 or sum(sst) <> 0
  )
  select app.rep_rows(jsonb_agg(jsonb_build_object(
           'key', a.variant_id, 'item', a.item_name, 'variant', a.variant_name,
           'category', coalesce(c.name, 'Uncategorised'),
           'qty', a.qty,
           'weightKg', case when a.weight_g = 0 then null else round(a.weight_g / 1000, 3) end,
           'netSen', a.net, 'sstSen', a.sst, 'costSen', a.cost, 'profitSen', a.net - a.cost,
           'marginPct', case when a.net <= 0 then null else round((a.net - a.cost) * 100.0 / a.net, 1) end)
         order by a.net desc, a.item_name, a.variant_name, a.variant_id))
  from agg a
  left join variants v on v.id = a.variant_id and v.shop_id = p_shop
  left join categories c on c.id = v.category_id and c.shop_id = p_shop
$$;

create function app.report_sales_by_category(p_shop uuid, p_from date, p_to date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with agg as (
    select coalesce(c.id, 'uncategorised') as key, coalesce(c.name, 'Uncategorised') as category, sum(l.qty)::bigint as qty,
           sum(l.net)::bigint as net, sum(l.sst)::bigint as sst, sum(l.cost)::bigint as cost
    from app.rep_lines(p_shop, p_from, p_to, p_outlet) l
    left join variants v on v.id = l.variant_id and v.shop_id = p_shop
    left join categories c on c.id = v.category_id and c.shop_id = p_shop
    group by 1, 2
  )
  select app.rep_rows(jsonb_agg(jsonb_build_object(
           'key', key, 'category', category, 'qty', qty, 'netSen', net, 'sstSen', sst, 'costSen', cost, 'profitSen', net - cost)
         order by net desc, category, key))
  from agg
$$;

create function app.report_sales_by_hour(p_shop uuid, p_from date, p_to date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with agg as (
    select h, count(*) filter (where kind = 'sale' and status = 'completed') as bills,
           coalesce(sum(total) filter (where kind = 'sale' and status = 'completed'), 0)::bigint as bill_total,
           coalesce(-sum(total) filter (where kind = 'refund' and not is_void and status = 'completed'), 0)::bigint as refunded,
           sum(total)::bigint as net
    from app.rep_events(p_shop, p_from, p_to, p_outlet) group by h
  )
  select app.rep_rows(jsonb_agg(jsonb_build_object(
           'key', h, 'hour', lpad(h::text, 2, '0') || ':00', 'bills', bills, 'billTotalSen', bill_total,
           'refundedSen', refunded, 'netSen', net) order by h))
  from agg
$$;

create function app.report_sales_by_daypart(p_shop uuid, p_from date, p_to date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with agg as (
    select case when h between 5 and 10 then 1 when h between 11 and 13 then 2 when h between 14 and 16 then 3
                when h between 17 and 20 then 4 else 5 end as part,
           count(*) filter (where kind = 'sale' and status = 'completed') as bills,
           coalesce(sum(total) filter (where kind = 'sale' and status = 'completed'), 0)::bigint as bill_total,
           coalesce(-sum(total) filter (where kind = 'refund' and not is_void and status = 'completed'), 0)::bigint as refunded,
           sum(total)::bigint as net
    from app.rep_events(p_shop, p_from, p_to, p_outlet) group by 1
  )
  select app.rep_rows(jsonb_agg(jsonb_build_object(
           'key', part,
           'daypart', (array['Morning (05:00 to 10:59)', 'Lunch (11:00 to 13:59)', 'Afternoon (14:00 to 16:59)',
                             'Evening (17:00 to 20:59)', 'Night (21:00 to 04:59)'])[part],
           'bills', bills, 'billTotalSen', bill_total, 'refundedSen', refunded, 'netSen', net) order by part))
  from agg
$$;

-- Payment types as the daily report splits them: all sales and all refunds of each method.
create function app.report_sales_by_payment(p_shop uuid, p_from date, p_to date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with agg as (
    select method, count(*) filter (where kind = 'sale') as sales,
           coalesce(sum(total) filter (where kind = 'sale'), 0)::bigint as sales_sen,
           count(*) filter (where kind = 'refund') as refunds,
           coalesce(-sum(total) filter (where kind = 'refund'), 0)::bigint as refunded,
           sum(total)::bigint as net
    from app.rep_events(p_shop, p_from, p_to, p_outlet) group by method
  )
  select app.rep_rows(jsonb_agg(jsonb_build_object(
           'key', method, 'method', app.payment_name(p_shop, method), 'sales', sales, 'salesSen', sales_sen,
           'refunds', refunds, 'refundedSen', refunded, 'netSen', net) order by net desc, method))
  from agg
$$;

create function app.report_sales_by_staff(p_shop uuid, p_from date, p_to date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with agg as (
    select staff_id, count(*) filter (where kind = 'sale' and status = 'completed') as bills,
           coalesce(sum(total) filter (where kind = 'sale' and status = 'completed'), 0)::bigint as bill_total,
           count(*) filter (where kind = 'sale' and status <> 'completed') as voids,
           coalesce(-sum(total) filter (where kind = 'refund' and not is_void and status = 'completed'), 0)::bigint as refunded,
           sum(total)::bigint as net
    from app.rep_events(p_shop, p_from, p_to, p_outlet) group by staff_id
  )
  select app.rep_rows(jsonb_agg(jsonb_build_object(
           'key', a.staff_id, 'staff', coalesce(st.name, a.staff_id), 'bills', a.bills, 'billTotalSen', a.bill_total,
           'avgBillSen', case when a.bills = 0 then 0 else round(a.bill_total::numeric / a.bills)::bigint end,
           'voids', a.voids, 'refundedSen', a.refunded, 'netSen', a.net) order by a.net desc, a.staff_id))
  from agg a left join staff st on st.shop_id = p_shop and st.id = a.staff_id
$$;

create function app.report_sales_by_order_type(p_shop uuid, p_from date, p_to date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with agg as (
    select order_type, count(*) filter (where kind = 'sale' and status = 'completed') as bills,
           coalesce(sum(total) filter (where kind = 'sale' and status = 'completed'), 0)::bigint as bill_total,
           coalesce(-sum(total) filter (where kind = 'refund' and not is_void and status = 'completed'), 0)::bigint as refunded,
           sum(total)::bigint as net
    from app.rep_events(p_shop, p_from, p_to, p_outlet) group by order_type
  )
  select app.rep_rows(jsonb_agg(jsonb_build_object(
           'key', order_type,
           'orderType', case order_type when 'dine_in' then 'Dine in' when 'delivery' then 'Delivery' else 'Takeaway' end,
           'bills', bills, 'billTotalSen', bill_total,
           'avgBillSen', case when bills = 0 then 0 else round(bill_total::numeric / bills)::bigint end,
           'refundedSen', refunded, 'netSen', net) order by net desc, order_type))
  from agg
$$;

create function app.report_sales_by_outlet(p_shop uuid, p_from date, p_to date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with agg as (
    select outlet_id, count(*) filter (where kind = 'sale' and status = 'completed') as bills,
           coalesce(sum(total) filter (where kind = 'sale' and status = 'completed'), 0)::bigint as bill_total,
           coalesce(-sum(total) filter (where kind = 'refund' and not is_void and status = 'completed'), 0)::bigint as refunded,
           sum(total)::bigint as net
    from app.rep_events(p_shop, p_from, p_to, p_outlet) group by outlet_id
  )
  select app.rep_rows(jsonb_agg(jsonb_build_object(
           'key', a.outlet_id, 'outlet', coalesce(o.name, 'Unknown outlet'), 'bills', a.bills, 'billTotalSen', a.bill_total,
           'avgBillSen', case when a.bills = 0 then 0 else round(a.bill_total::numeric / a.bills)::bigint end,
           'refundedSen', a.refunded, 'netSen', a.net) order by o.sort_order, o.name, a.outlet_id))
  from agg a left join outlets o on o.shop_id = p_shop and o.id = a.outlet_id
$$;

-- Discounts given on completed sales (the dashboard's discount figures), plus points redeemed and what each voucher gave.
create function app.report_discounts(p_shop uuid, p_from date, p_to date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with s as (
    select id, voucher_code, voucher_discount_sen as voucher, manual_discount_sen as manual,
           coalesce(points_discount_sen, 0) as points, manual_discount_reasons as reasons
    from sales where shop_id = p_shop and business_date between p_from and p_to and status = 'completed'
      and (p_outlet is null or outlet_id = p_outlet)
  ),
  u as (
    select 'Promotion' as type, coalesce(max(p.name), l.promotion_id) as name, count(*) as uses,
           sum(l.promotion_discount_sen)::bigint as amount, 'p:' || l.promotion_id as key
    from s join sale_lines l on l.sale_id = s.id and l.shop_id = p_shop
    left join promotions p on p.id = l.promotion_id and p.shop_id = p_shop
    where l.promotion_id is not null and l.promotion_discount_sen > 0
    group by l.promotion_id
    union all
    select 'Voucher', coalesce(voucher_code, 'Unknown code'), count(*), sum(voucher)::bigint, 'v:' || coalesce(voucher_code, '')
    from s where voucher > 0 group by voucher_code
    union all
    select 'Manual discount', coalesce(nullif(array_to_string(reasons, '; '), ''), 'No reason given'), count(*),
           sum(manual)::bigint, 'm:' || array_to_string(reasons, '; ')
    from s where manual > 0 group by reasons
    union all
    select 'Points redeemed', 'Member points', count(*), sum(points)::bigint, 'points'
    from s where points > 0 having count(*) > 0
  )
  select app.rep_rows(jsonb_agg(jsonb_build_object(
           'key', key, 'type', type, 'name', name, 'uses', uses, 'discountSen', amount) order by type, amount desc, key))
  from u
$$;

-- Refunds and voids, one row each (the list is capped; the totals cover every one).
create function app.report_refunds(p_shop uuid, p_from date, p_to date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with a as (
    select r.* from refunds r
    where r.shop_id = p_shop and r.created_at >= app.myt_start(p_from) and r.created_at < app.myt_start(p_to + 1)
      and (p_outlet is null or r.outlet_id = p_outlet)
  ),
  t as (
    select count(*) as n, coalesce(sum(total_sen), 0)::bigint as total,
           count(*) filter (where is_void) as voids, coalesce(sum(total_sen) filter (where is_void), 0)::bigint as void_total
    from a
  ),
  page as (select * from a order by created_at desc, id limit 1000)
  select jsonb_build_object(
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
               'date', to_char(p.created_at at time zone 'Asia/Kuala_Lumpur', 'YYYY-MM-DD'),
               'time', to_char(p.created_at at time zone 'Asia/Kuala_Lumpur', 'HH24:MI'),
               'receipt', s.receipt_no, 'type', case when p.is_void then 'Void' else 'Refund' end,
               'staff', coalesce(st.name, p.staff_id), 'approvedBy', coalesce(ap.name, p.approved_by),
               'reason', p.reason, 'method', app.payment_name(p_shop, p.method), 'amountSen', p.total_sen)
             order by p.created_at desc, p.id)
      from page p
      join sales s on s.id = p.sale_id and s.shop_id = p_shop
      left join staff st on st.shop_id = p_shop and st.id = p.staff_id
      left join staff ap on ap.shop_id = p_shop and ap.id = p.approved_by), '[]'::jsonb),
    'count', t.n, 'truncated', t.n > 1000, 'limit', 1000,
    'totals', jsonb_build_object('amountSen', t.total),
    'summary', jsonb_build_object('voids', t.voids, 'voidSen', t.void_total, 'refunds', t.n - t.voids, 'refundSen', t.total - t.void_total))
  from t
$$;

create index if not exists open_order_voids_created_idx on open_order_voids (shop_id, created_at);

-- Lines taken off a table order before it was paid (no money moved, so they are not refunds).
create function app.report_order_voids(p_shop uuid, p_from date, p_to date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with a as (
    select v.id, v.created_at, v.qty, v.reason, v.staff_id, v.approved_by, l.item_name, l.variant_name,
           o.table_id, l.unit_price_sen::bigint * v.qty as value
    from open_order_voids v
    join open_order_lines l on l.shop_id = p_shop and l.id = v.line_id
    join open_orders o on o.shop_id = p_shop and o.id = v.order_id
    where v.shop_id = p_shop and v.created_at >= app.myt_start(p_from) and v.created_at < app.myt_start(p_to + 1)
      and (p_outlet is null or o.outlet_id = p_outlet)
  ),
  t as (select count(*) as n, coalesce(sum(qty), 0)::bigint as qty, coalesce(sum(value), 0)::bigint as value from a),
  page as (select * from a order by created_at desc, id limit 1000)
  select jsonb_build_object(
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
               'date', to_char(p.created_at at time zone 'Asia/Kuala_Lumpur', 'YYYY-MM-DD'),
               'time', to_char(p.created_at at time zone 'Asia/Kuala_Lumpur', 'HH24:MI'),
               'table', d.name, 'item', p.item_name, 'variant', p.variant_name, 'qty', p.qty, 'valueSen', p.value,
               'reason', p.reason, 'staff', coalesce(st.name, p.staff_id), 'approvedBy', coalesce(ap.name, p.approved_by))
             order by p.created_at desc, p.id)
      from page p
      left join dining_tables d on d.shop_id = p_shop and d.id = p.table_id
      left join staff st on st.shop_id = p_shop and st.id = p.staff_id
      left join staff ap on ap.shop_id = p_shop and ap.id = p.approved_by), '[]'::jsonb),
    'count', t.n, 'truncated', t.n > 1000, 'limit', 1000,
    'totals', jsonb_build_object('qty', t.qty, 'valueSen', t.value))
  from t
$$;

-- SST and service charge per day, from the daily report's figures, with the service charge's own SST and the taxed/untaxed sales.
create function app.report_tax(p_shop uuid, p_from date, p_to date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with core as (
    select e from jsonb_array_elements(sales_summary_core(p_shop, p_from, p_to, p_outlet)) e
  ),
  lines as (
    select d, sum(net) filter (where taxed)::bigint as taxed, sum(net) filter (where not taxed)::bigint as untaxed
    from (
      select s.business_date as d, l.net_sen::bigint as net, l.sst_rate_bp > 0 as taxed
      from sales s join sale_lines l on l.sale_id = s.id and l.shop_id = p_shop
      where s.shop_id = p_shop and s.business_date between p_from and p_to and (p_outlet is null or s.outlet_id = p_outlet)
      union all
      select (r.created_at at time zone 'Asia/Kuala_Lumpur')::date, -rl.net_sen::bigint, l.sst_rate_bp > 0
      from refunds r
      join refund_lines rl on rl.refund_id = r.id and rl.shop_id = p_shop
      join sale_lines l on l.id = rl.sale_line_id and l.shop_id = p_shop
      where r.shop_id = p_shop and r.created_at >= app.myt_start(p_from) and r.created_at < app.myt_start(p_to + 1)
        and (p_outlet is null or r.outlet_id = p_outlet)
    ) x group by d
  ),
  sc as (
    select d, sum(v)::bigint as sst from (
      select business_date as d, service_charge_sst_sen::bigint as v from sales
      where shop_id = p_shop and business_date between p_from and p_to and (p_outlet is null or outlet_id = p_outlet)
      union all
      select (created_at at time zone 'Asia/Kuala_Lumpur')::date, -service_charge_sst_sen::bigint from refunds
      where shop_id = p_shop and created_at >= app.myt_start(p_from) and created_at < app.myt_start(p_to + 1)
        and (p_outlet is null or outlet_id = p_outlet)
    ) x group by d
  )
  select app.rep_rows(jsonb_agg(jsonb_build_object(
           'date', c.e ->> 'date',
           'taxedSalesSen', coalesce(lines.taxed, 0), 'untaxedSalesSen', coalesce(lines.untaxed, 0),
           'serviceChargeSen', coalesce((c.e ->> 'serviceChargeSen')::bigint, 0),
           'sstItemsSen', (c.e ->> 'sstSen')::bigint - coalesce(sc.sst, 0),
           'sstServiceChargeSen', coalesce(sc.sst, 0),
           'sstSen', (c.e ->> 'sstSen')::bigint,
           'roundingSen', (c.e ->> 'roundingSen')::bigint,
           'netSen', (c.e ->> 'netSen')::bigint)
         order by c.e ->> 'date'))
  from core c
  left join lines on lines.d = (c.e ->> 'date')::date
  left join sc on sc.d = (c.e ->> 'date')::date
$$;

revoke all on function app.myt_start(date), app.rep_rows(jsonb), app.rep_events(uuid, date, date, uuid),
  app.rep_lines(uuid, date, date, uuid), app.report_sales_summary(uuid, date, date, uuid),
  app.report_sales_by_item(uuid, date, date, uuid), app.report_sales_by_category(uuid, date, date, uuid),
  app.report_sales_by_hour(uuid, date, date, uuid), app.report_sales_by_daypart(uuid, date, date, uuid),
  app.report_sales_by_payment(uuid, date, date, uuid), app.report_sales_by_staff(uuid, date, date, uuid),
  app.report_sales_by_order_type(uuid, date, date, uuid), app.report_sales_by_outlet(uuid, date, date, uuid),
  app.report_discounts(uuid, date, date, uuid), app.report_refunds(uuid, date, date, uuid),
  app.report_order_voids(uuid, date, date, uuid), app.report_tax(uuid, date, date, uuid)
  from public, anon, authenticated;
