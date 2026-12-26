-- Member, table, kitchen and QR order reports for bo_report (20261224500000).
-- A member's phone number is shown masked only. Points and credit have no outlet, so those two reports ignore the outlet.

create index if not exists points_ledger_shop_created_idx on points_ledger (shop_id, created_at);
create index if not exists credit_ledger_shop_created_idx on credit_ledger (shop_id, created_at);
create index if not exists kitchen_tickets_shop_sent_idx on kitchen_tickets (shop_id, sent_at);

-- Points and store credit per day, from the ledgers.
create function app.report_member_points_credit(p_shop uuid, p_from date, p_to date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with a as (
    select (created_at at time zone 'Asia/Kuala_Lumpur')::date as d,
           coalesce(sum(points) filter (where kind in ('earn', 'restore', 'reverse')), 0)::bigint as earned,
           coalesce(-sum(points) filter (where kind = 'redeem'), 0)::bigint as redeemed,
           coalesce(-sum(points) filter (where kind = 'expire'), 0)::bigint as expired,
           coalesce(sum(points) filter (where kind = 'adjust'), 0)::bigint as points_adjusted,
           0::bigint as topup, 0::bigint as spent, 0::bigint as refunded, 0::bigint as credit_adjusted
    from points_ledger
    where shop_id = p_shop and created_at >= app.myt_start(p_from) and created_at < app.myt_start(p_to + 1)
    group by 1
    union all
    select (created_at at time zone 'Asia/Kuala_Lumpur')::date, 0, 0, 0, 0,
           coalesce(sum(amount_sen) filter (where kind = 'topup'), 0)::bigint,
           coalesce(-sum(amount_sen) filter (where kind = 'spend'), 0)::bigint,
           coalesce(sum(amount_sen) filter (where kind = 'refund'), 0)::bigint,
           coalesce(sum(amount_sen) filter (where kind = 'adjust'), 0)::bigint
    from credit_ledger
    where shop_id = p_shop and created_at >= app.myt_start(p_from) and created_at < app.myt_start(p_to + 1)
    group by 1
  ),
  b as (
    select d, sum(earned)::bigint as earned, sum(redeemed)::bigint as redeemed, sum(expired)::bigint as expired,
           sum(points_adjusted)::bigint as points_adjusted, sum(topup)::bigint as topup, sum(spent)::bigint as spent,
           sum(refunded)::bigint as refunded, sum(credit_adjusted)::bigint as credit_adjusted
    from a group by d
  )
  select app.rep_rows(jsonb_agg(jsonb_build_object(
           'date', to_char(d, 'YYYY-MM-DD'), 'earned', earned, 'redeemed', redeemed, 'expired', expired,
           'pointsAdjusted', points_adjusted, 'topupSen', topup, 'spentSen', spent, 'creditRefundedSen', refunded,
           'creditAdjustedSen', credit_adjusted) order by d))
  from b
$$;

create function app.report_new_members(p_shop uuid, p_from date, p_to date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with a as (
    select joined_on, count(*) as members, count(*) filter (where marketing_consent) as consented
    from members where shop_id = p_shop and joined_on between p_from and p_to group by joined_on
  )
  select app.rep_rows(jsonb_agg(jsonb_build_object(
           'date', to_char(joined_on, 'YYYY-MM-DD'), 'members', members, 'consented', consented) order by joined_on))
  from a
$$;

-- The 100 members who spent most in the period: their sales less their refunds.
create function app.report_top_customers(p_shop uuid, p_from date, p_to date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with ev as (
    select member_id, 1 as visit, total_sen::bigint as total
    from sales
    where shop_id = p_shop and member_id is not null and business_date between p_from and p_to
      and (p_outlet is null or outlet_id = p_outlet)
    union all
    select s.member_id, 0, -r.total_sen::bigint
    from refunds r join sales s on s.id = r.sale_id and s.shop_id = p_shop
    where r.shop_id = p_shop and s.member_id is not null
      and r.created_at >= app.myt_start(p_from) and r.created_at < app.myt_start(p_to + 1)
      and (p_outlet is null or r.outlet_id = p_outlet)
  ),
  visits as (
    select member_id, count(*) as n from sales
    where shop_id = p_shop and member_id is not null and status = 'completed' and business_date between p_from and p_to
      and (p_outlet is null or outlet_id = p_outlet)
    group by member_id
  ),
  a as (
    select member_id, sum(total)::bigint as spend from ev group by member_id having sum(total) > 0
  ),
  n as (select count(*) as n from a),
  page as (select * from a order by spend desc, member_id limit 100)
  select jsonb_build_object(
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
               'key', p.member_id, 'member', coalesce(m.name, 'Deleted member'), 'phone', coalesce(m.phone_mask, ''),
               'visits', coalesce(v.n, 0), 'spendSen', p.spend,
               'avgSen', case when coalesce(v.n, 0) = 0 then 0 else round(p.spend::numeric / v.n)::bigint end)
             order by p.spend desc, p.member_id)
      from page p
      left join members m on m.shop_id = p_shop and m.id = p.member_id
      left join visits v on v.member_id = p.member_id), '[]'::jsonb),
    'count', n.n, 'truncated', n.n > 100, 'limit', 100)
  from n
$$;

-- Table turnover: the table orders paid in the period, per table. An order's time is from opening to its last payment.
create function app.report_tables(p_shop uuid, p_from date, p_to date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with o as (
    select app.live_order(p_shop, s.open_order_id) as order_id, sum(s.total_sen)::bigint as total, max(s.created_at) as paid_at
    from sales s
    where s.shop_id = p_shop and s.business_date between p_from and p_to and s.status = 'completed' and s.open_order_id is not null
      and (p_outlet is null or s.outlet_id = p_outlet)
    group by 1
  ),
  a as (
    select oo.table_id, count(*) as orders, sum(o.total)::bigint as total,
           avg(greatest(extract(epoch from o.paid_at - oo.created_at), 0) / 60) as minutes,
           count(distinct (o.paid_at at time zone 'Asia/Kuala_Lumpur')::date) as days
    from o join open_orders oo on oo.shop_id = p_shop and oo.id = o.order_id
    group by oo.table_id
  )
  select app.rep_rows(jsonb_agg(jsonb_build_object(
           'key', a.table_id, 'table', t.name, 'outlet', ou.name, 'seats', t.seats, 'orders', a.orders,
           'turnsPerDay', round(a.orders::numeric / greatest(a.days, 1), 1), 'avgMinutes', round(a.minutes)::integer,
           'spendSen', a.total, 'avgSen', round(a.total::numeric / a.orders)::bigint)
         order by ou.name, t.name, a.table_id))
  from a
  left join dining_tables t on t.shop_id = p_shop and t.id = a.table_id
  left join outlets ou on ou.shop_id = p_shop and ou.id = t.outlet_id
$$;

-- How long new kitchen tickets took, per station. A ticket not marked done counts as a ticket but not in the times.
create function app.report_kitchen_times(p_shop uuid, p_from date, p_to date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with a as (
    select station_id, count(*) as tickets, count(done_at) as done,
           avg(greatest(extract(epoch from done_at - sent_at), 0) / 60) as avg_min,
           max(greatest(extract(epoch from done_at - sent_at), 0) / 60) filter (where done_at is not null) as max_min
    from kitchen_tickets
    where shop_id = p_shop and kind = 'new' and sent_at >= app.myt_start(p_from) and sent_at < app.myt_start(p_to + 1)
      and (p_outlet is null or outlet_id = p_outlet)
    group by station_id
  ),
  late as (
    select t.station_id, count(*) as n
    from kitchen_tickets t join kitchen_stations s on s.shop_id = p_shop and s.id = t.station_id
    where t.shop_id = p_shop and t.kind = 'new' and t.sent_at >= app.myt_start(p_from) and t.sent_at < app.myt_start(p_to + 1)
      and (p_outlet is null or t.outlet_id = p_outlet) and t.done_at - t.sent_at >= make_interval(mins => s.red_min)
    group by t.station_id
  )
  select app.rep_rows(jsonb_agg(jsonb_build_object(
           'key', a.station_id, 'station', s.name, 'outlet', o.name, 'tickets', a.tickets, 'done', a.done,
           'avgMinutes', round(a.avg_min::numeric, 1), 'maxMinutes', round(a.max_min::numeric, 1), 'late', coalesce(late.n, 0))
         order by o.name, s.name, a.station_id))
  from a
  left join kitchen_stations s on s.shop_id = p_shop and s.id = a.station_id
  left join outlets o on o.shop_id = p_shop and o.id = s.outlet_id
  left join late on late.station_id = a.station_id
$$;

-- QR orders per day. A pending order that is too old reads as expired (as the counter shows it).
create function app.report_qr_orders(p_shop uuid, p_from date, p_to date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with a as (
    select d, count(*) as orders,
           count(*) filter (where status = 'accepted') as accepted,
           count(*) filter (where status = 'rejected') as rejected,
           count(*) filter (where status = 'expired') as expired,
           count(*) filter (where status = 'pending') as pending,
           coalesce(sum(total_sen) filter (where status = 'accepted'), 0)::bigint as accepted_sen
    from (
      select (created_at at time zone 'Asia/Kuala_Lumpur')::date as d, app.qr_status_of(status, created_at) as status, total_sen
      from qr_orders
      where shop_id = p_shop and created_at >= app.myt_start(p_from) and created_at < app.myt_start(p_to + 1)
        and (p_outlet is null or outlet_id = p_outlet)
    ) q
    group by d
  )
  select app.rep_rows(jsonb_agg(jsonb_build_object(
           'date', to_char(d, 'YYYY-MM-DD'), 'orders', orders, 'accepted', accepted, 'rejected', rejected, 'expired', expired,
           'pending', pending, 'acceptedSen', accepted_sen) order by d))
  from a
$$;

revoke all on function app.report_member_points_credit(uuid, date, date, uuid), app.report_new_members(uuid, date, date, uuid),
  app.report_top_customers(uuid, date, date, uuid), app.report_tables(uuid, date, date, uuid),
  app.report_kitchen_times(uuid, date, date, uuid), app.report_qr_orders(uuid, date, date, uuid)
  from public, anon, authenticated;
