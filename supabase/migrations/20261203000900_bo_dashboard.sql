-- Back office dashboard: everything the dashboard shows for a date range and a time-of-day window,
-- in one owner-only, read-only call.
--   p_from, p_to          MYT calendar days, inclusive (at most 367 days).
--   p_time_from, p_time_to  'HH:MM' MYT time of day, both inclusive to the end of the minute
--                         ('00:00' to '23:59' is the whole day). A sale counts by the time it was made.
-- Completed sales count on their business date; voided sales are only the void count. Refunds
-- (not voids) count on the MYT date of the refund; refunds of a sale that was voided later are left
-- out, as the voided sale is already out. Unpaid pre-orders (open or ready, no sale yet)
-- count on the day they were booked. Money is integer sen.
create function bo_dashboard(p_from date, p_to date, p_time_from text default '00:00', p_time_to text default '23:59')
returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  v_start timestamptz;
  v_end timestamptz;
  v_tf time;
  v_tt_ex time;
  v_result jsonb;
begin
  perform require_owner();
  if p_from is null or p_to is null or p_to < p_from then
    raise exception 'rejected: bad range';
  end if;
  if p_to - p_from > 366 then
    raise exception 'rejected: range too large';
  end if;
  if p_time_from is null or p_time_to is null
     or p_time_from !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' or p_time_to !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then
    raise exception 'rejected: bad time window';
  end if;
  v_tf := p_time_from::time;
  if p_time_to::time < v_tf then
    raise exception 'rejected: bad time window';
  end if;
  v_tt_ex := case when p_time_to::time >= '23:59'::time then null else p_time_to::time + interval '1 minute' end;
  v_start := p_from::timestamp at time zone 'Asia/Kuala_Lumpur';
  v_end := (p_to + 1)::timestamp at time zone 'Asia/Kuala_Lumpur';

  with
  s as (
    select x.id, x.business_date as d, extract(hour from x.created_at at time zone 'Asia/Kuala_Lumpur')::int as h,
           x.payment_method as m, x.status, x.total_sen, x.sst_sen,
           x.promotion_discount_sen + x.voucher_discount_sen + x.manual_discount_sen as disc,
           x.voucher_discount_sen as voucher, x.manual_discount_sen as manual,
           coalesce(l.qty, 0) as items
    from sales x
    left join (select sale_id, sum(qty)::bigint as qty from sale_lines group by sale_id) l on l.sale_id = x.id
    where x.business_date between p_from and p_to
      and (x.created_at at time zone 'Asia/Kuala_Lumpur')::time >= v_tf
      and (v_tt_ex is null or (x.created_at at time zone 'Asia/Kuala_Lumpur')::time < v_tt_ex)
  ),
  ev as (
    select case when status = 'completed' then 'sale' else 'void' end as kind, d, h, m,
           total_sen::bigint as total, sst_sen::bigint as sst, disc::bigint as disc, items
    from s
    union all
    select 'refund', (r.created_at at time zone 'Asia/Kuala_Lumpur')::date,
           extract(hour from r.created_at at time zone 'Asia/Kuala_Lumpur')::int, r.method,
           r.total_sen::bigint, 0, 0, 0
    from refunds r
    where not r.is_void
      and not exists (select 1 from sales vs where vs.id = r.sale_id and vs.status = 'voided')
      and r.created_at >= v_start and r.created_at < v_end
      and (r.created_at at time zone 'Asia/Kuala_Lumpur')::time >= v_tf
      and (v_tt_ex is null or (r.created_at at time zone 'Asia/Kuala_Lumpur')::time < v_tt_ex)
    union all
    select 'unpaid', (p.created_at at time zone 'Asia/Kuala_Lumpur')::date,
           extract(hour from p.created_at at time zone 'Asia/Kuala_Lumpur')::int, null,
           p.due_sen::bigint, 0, 0, 0
    from preorders p
    where p.sale_id is null and p.status in ('open', 'ready')
      and p.created_at >= v_start and p.created_at < v_end
      and (p.created_at at time zone 'Asia/Kuala_Lumpur')::time >= v_tf
      and (v_tt_ex is null or (p.created_at at time zone 'Asia/Kuala_Lumpur')::time < v_tt_ex)
  ),
  b as (
    select grouping(d) as gd, grouping(h) as gh, grouping(m) as gm, d, h, m,
      jsonb_build_object(
        'billCount', count(*) filter (where kind = 'sale'),
        'billNettSen', coalesce(sum(total) filter (where kind = 'sale'), 0),
        'itemCount', coalesce(sum(items) filter (where kind = 'sale'), 0),
        'discountSen', coalesce(sum(disc) filter (where kind = 'sale'), 0),
        'sstSen', coalesce(sum(sst) filter (where kind = 'sale'), 0),
        'voidCount', count(*) filter (where kind = 'void'),
        'refundsSen', coalesce(sum(total) filter (where kind = 'refund'), 0),
        'refundCount', count(*) filter (where kind = 'refund'),
        'unpaidCount', count(*) filter (where kind = 'unpaid'),
        'unpaidSen', coalesce(sum(total) filter (where kind = 'unpaid'), 0)
      ) as j
    from ev
    group by grouping sets ((d), (h), (m), ())
  ),
  lines as (
    select l.variant_id, l.item_name || ' ' || l.variant_name as name, l.qty::bigint as qty, l.net_sen::bigint as net,
           l.promotion_id, l.promotion_discount_sen::bigint as promo,
           coalesce(v.category_id, 'uncategorised') as category_id, coalesce(c.name, 'Uncategorised') as category
    from sale_lines l
    join s on s.id = l.sale_id and s.status = 'completed'
    left join variants v on v.id = l.variant_id
    left join categories c on c.id = v.category_id
  ),
  by_item as (
    select variant_id, max(name) as name, sum(qty) as qty, sum(net) as net
    from lines group by variant_id
    order by sum(qty) desc, sum(net) desc, variant_id limit 100
  ),
  by_cat as (
    select category_id, max(category) as category, sum(qty) as qty, sum(net) as net from lines group by category_id
  ),
  by_promo as (
    select l.promotion_id as k, coalesce(max(p.name), l.promotion_id) as name, sum(l.promo) as amount, count(*) as uses
    from lines l left join promotions p on p.id = l.promotion_id
    where l.promotion_id is not null and l.promo > 0
    group by l.promotion_id
  )
  select jsonb_build_object(
    'totals', coalesce((select j from b where gd = 1 and gh = 1 and gm = 1), '{}'::jsonb),
    'byDay', coalesce((select jsonb_agg(jsonb_build_object('date', to_char(d, 'YYYY-MM-DD')) || j order by d) from b where gd = 0), '[]'::jsonb),
    'byHour', coalesce((select jsonb_agg(jsonb_build_object('hour', h) || j order by h) from b where gh = 0), '[]'::jsonb),
    'byMethod', coalesce((select jsonb_agg(jsonb_build_object('method', m) || j order by m) from b where gm = 0 and m is not null), '[]'::jsonb),
    'byItem', coalesce((select jsonb_agg(jsonb_build_object('variantId', variant_id, 'name', name, 'qty', qty, 'netSen', net)
                                         order by qty desc, net desc, variant_id) from by_item), '[]'::jsonb),
    'byCategory', coalesce((select jsonb_agg(jsonb_build_object('id', category_id, 'name', category, 'qty', qty, 'netSen', net)
                                             order by net desc, category, category_id) from by_cat), '[]'::jsonb),
    'byDiscount', coalesce((
      select jsonb_agg(jsonb_build_object('key', k, 'name', name, 'discountSen', amount, 'count', uses) order by amount desc, k)
      from (
        select k, name, amount, uses from by_promo
        union all
        select 'voucher', 'Voucher', sum(voucher)::bigint, count(*) filter (where voucher > 0) from s
          where status = 'completed' having sum(voucher) > 0
        union all
        select 'manual', 'Manual discount', sum(manual)::bigint, count(*) filter (where manual > 0) from s
          where status = 'completed' having sum(manual) > 0
      ) u
    ), '[]'::jsonb)
  ) into v_result;
  return v_result;
end
$$;

revoke execute on function bo_dashboard(date, date, text, text) from public, anon;
grant execute on function bo_dashboard(date, date, text, text) to authenticated;

-- One sales series for the dashboard's Sales trend card, for the same range and time-of-day window.
--   p_group       'day' (key YYYY-MM-DD), 'hour' (key 0 to 23, summed over the range) or
--                 'dow' (key 1 = Monday to 7 = Sunday, summed over the range).
--   p_item_id     only this variant's lines (qty and net of its lines), or
--   p_category_id only lines of variants in this category ('uncategorised' for none); not both.
-- With neither, each completed sale counts whole (sen = bill total). Voided sales are left out.
-- Returns a jsonb array of {key, bills, sen, qty}, only for the slots that have sales.
create function bo_sales_series(
  p_from date, p_to date, p_time_from text default '00:00', p_time_to text default '23:59',
  p_group text default 'day', p_item_id text default null, p_category_id text default null
)
returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  v_tf time;
  v_tt_ex time;
  v_start timestamptz;
  v_end timestamptz;
  v_result jsonb;
begin
  perform require_owner();
  if p_from is null or p_to is null or p_to < p_from then
    raise exception 'rejected: bad range';
  end if;
  if p_to - p_from > 366 then
    raise exception 'rejected: range too large';
  end if;
  if p_time_from is null or p_time_to is null
     or p_time_from !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' or p_time_to !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then
    raise exception 'rejected: bad time window';
  end if;
  v_tf := p_time_from::time;
  if p_time_to::time < v_tf then
    raise exception 'rejected: bad time window';
  end if;
  if p_group is null or p_group not in ('day', 'hour', 'dow') then
    raise exception 'rejected: bad grouping';
  end if;
  if p_item_id is not null and p_category_id is not null then
    raise exception 'rejected: choose an item or a category, not both';
  end if;
  v_tt_ex := case when p_time_to::time >= '23:59'::time then null else p_time_to::time + interval '1 minute' end;
  v_start := p_from::timestamp at time zone 'Asia/Kuala_Lumpur';
  v_end := (p_to + 1)::timestamp at time zone 'Asia/Kuala_Lumpur';

  with
  s as (
    select x.id, x.business_date as d, extract(hour from x.created_at at time zone 'Asia/Kuala_Lumpur')::int as h,
           extract(isodow from x.business_date)::int as w, x.total_sen::bigint as total
    from sales x
    where x.status = 'completed'
      and x.business_date between p_from and p_to
      and (x.created_at at time zone 'Asia/Kuala_Lumpur')::time >= v_tf
      and (v_tt_ex is null or (x.created_at at time zone 'Asia/Kuala_Lumpur')::time < v_tt_ex)
  ),
  r as (
    select s.d, s.h, s.w, s.id as sale_id, s.total as sen, coalesce(l.qty, 0)::bigint as qty
    from s
    left join (select sale_id, sum(qty)::bigint as qty from sale_lines group by sale_id) l on l.sale_id = s.id
    where p_item_id is null and p_category_id is null
    union all
    select s.d, s.h, s.w, s.id, l.net_sen::bigint, l.qty::bigint
    from s
    join sale_lines l on l.sale_id = s.id
    left join variants v on v.id = l.variant_id
    where (p_item_id is not null and l.variant_id = p_item_id)
       or (p_category_id is not null and coalesce(v.category_id, 'uncategorised') = p_category_id)
    union all
    -- Refunds come off on the MYT day and hour of the refund (as bo_dashboard does), with the same
    -- time-of-day window. They are not bills (sale_id null), and take their qty off. Void refunds are
    -- left out, and so are refunds of a sale voided later: the voided sale is already out.
    select (f.created_at at time zone 'Asia/Kuala_Lumpur')::date, extract(hour from f.created_at at time zone 'Asia/Kuala_Lumpur')::int,
           extract(isodow from f.created_at at time zone 'Asia/Kuala_Lumpur')::int, null::text,
           -f.total_sen::bigint, -coalesce(rl.qty, 0)::bigint
    from refunds f
    left join (select refund_id, sum(qty)::bigint as qty from refund_lines group by refund_id) rl on rl.refund_id = f.id
    where p_item_id is null and p_category_id is null
      and not f.is_void
      and not exists (select 1 from sales vs where vs.id = f.sale_id and vs.status = 'voided')
      and f.created_at >= v_start and f.created_at < v_end
      and (f.created_at at time zone 'Asia/Kuala_Lumpur')::time >= v_tf
      and (v_tt_ex is null or (f.created_at at time zone 'Asia/Kuala_Lumpur')::time < v_tt_ex)
    union all
    select (f.created_at at time zone 'Asia/Kuala_Lumpur')::date, extract(hour from f.created_at at time zone 'Asia/Kuala_Lumpur')::int,
           extract(isodow from f.created_at at time zone 'Asia/Kuala_Lumpur')::int, null::text,
           -rl.net_sen::bigint, -rl.qty::bigint
    from refunds f
    join refund_lines rl on rl.refund_id = f.id
    join sale_lines l on l.id = rl.sale_line_id
    left join variants v on v.id = l.variant_id
    where ((p_item_id is not null and l.variant_id = p_item_id)
        or (p_category_id is not null and coalesce(v.category_id, 'uncategorised') = p_category_id))
      and not f.is_void
      and not exists (select 1 from sales vs where vs.id = f.sale_id and vs.status = 'voided')
      and f.created_at >= v_start and f.created_at < v_end
      and (f.created_at at time zone 'Asia/Kuala_Lumpur')::time >= v_tf
      and (v_tt_ex is null or (f.created_at at time zone 'Asia/Kuala_Lumpur')::time < v_tt_ex)
  ),
  g as (
    select case p_group when 'day' then to_char(d, 'YYYY-MM-DD') when 'hour' then h::text else w::text end as k,
           case p_group when 'day' then d - date '2000-01-01' when 'hour' then h else w end as ord,
           count(distinct sale_id) as bills, sum(sen)::bigint as sen, sum(qty)::bigint as qty
    from r
    group by 1, 2
  )
  select coalesce(jsonb_agg(jsonb_build_object('key', k, 'bills', bills, 'sen', sen, 'qty', qty) order by ord), '[]'::jsonb)
  into v_result from g;
  return v_result;
end
$$;

revoke execute on function bo_sales_series(date, date, text, text, text, text, text) from public, anon;
grant execute on function bo_sales_series(date, date, text, text, text, text, text) to authenticated;
