-- Outlet filters for the back-office reports, and the daily report's per-outlet split.
--
-- The existing functions keep their signatures (they still answer for every outlet at once). Each report that gets an outlet filter
-- has an overload with the outlet as an extra, required last argument (null means every outlet; otherwise one of the shop's
-- outlets). The overloads are the other bodies with one added condition, so "all outlets" totals equal the sum of the outlets.
-- Nothing here re-creates a permission-gated function, so the gates are unchanged (the overloads carry their own).

CREATE OR REPLACE FUNCTION public.sales_summary_core(p_shop uuid, p_from date, p_to date, p_outlet uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  v_start timestamptz;
  v_end timestamptz;
begin
  if p_from is null or p_to is null or p_to < p_from then
    raise exception 'rejected: bad range';
  end if;
  if p_to - p_from > 366 then
    raise exception 'rejected: range too large';
  end if;
  v_start := p_from::timestamp at time zone 'Asia/Kuala_Lumpur';
  v_end := (p_to + 1)::timestamp at time zone 'Asia/Kuala_Lumpur';

  return coalesce(
    (
      with s as (
        select x.id, x.business_date as d, x.payment_method as m, x.total_sen, x.sst_sen,
               x.rounding_adjustment_sen, x.promotion_discount_sen, x.voucher_discount_sen, x.manual_discount_sen,
               coalesce(l.rev, 0) as rev, coalesce(l.cost, 0) as cost
        from sales x
        left join (
          select sale_id, sum(net_sen)::bigint as rev, sum(unit_cost_sen::bigint * qty) as cost
          from sale_lines where shop_id = p_shop group by sale_id
        ) l on l.sale_id = x.id
        where x.shop_id = p_shop and x.business_date between p_from and p_to
          and (p_outlet is null or x.outlet_id = p_outlet)
      ),
      r as (
        select x.id, (x.created_at at time zone 'Asia/Kuala_Lumpur')::date as d, x.method as m, x.total_sen,
               x.rounding_adjustment_sen,
               coalesce(l.rev, 0) as rev, coalesce(l.cost, 0) as cost, coalesce(l.sst, 0) as sst
        from refunds x
        left join (
          select refund_id, sum(net_sen)::bigint as rev, sum(cost_sen)::bigint as cost, sum(sst_sen)::bigint as sst
          from refund_lines where shop_id = p_shop group by refund_id
        ) l on l.refund_id = x.id
        where x.shop_id = p_shop and x.created_at >= v_start and x.created_at < v_end
          and (p_outlet is null or x.outlet_id = p_outlet)
      ),
      sd as (
        select d, count(*) as n, sum(total_sen)::bigint as total, sum(rev) as rev, sum(cost) as cost,
               sum(sst_sen)::bigint as sst, sum(rounding_adjustment_sen)::bigint as rounding,
               sum(promotion_discount_sen)::bigint as promo, sum(voucher_discount_sen)::bigint as voucher,
               sum(manual_discount_sen)::bigint as manual
        from s group by d
      ),
      rd as (
        select d, count(*) as n, sum(total_sen)::bigint as total, sum(rev) as rev, sum(cost) as cost,
               sum(sst) as sst, sum(rounding_adjustment_sen)::bigint as rounding
        from r group by d
      ),
      sm as (select d, m, sum(total_sen)::bigint as total from s group by d, m),
      rm as (select d, m, sum(total_sen)::bigint as total from r group by d, m),
      days as (select d from sd union select d from rd)
      select jsonb_agg(
        jsonb_build_object(
          'date', to_char(days.d, 'YYYY-MM-DD'),
          'salesSen', coalesce(sd.total, 0),
          'salesCount', coalesce(sd.n, 0),
          'refundsSen', coalesce(rd.total, 0),
          'refundsCount', coalesce(rd.n, 0),
          'netSen', coalesce(sd.total, 0) - coalesce(rd.total, 0),
          'revenueSen', coalesce(sd.rev, 0) - coalesce(rd.rev, 0),
          'costSen', coalesce(sd.cost, 0) - coalesce(rd.cost, 0),
          'profitSen', (coalesce(sd.rev, 0) - coalesce(rd.rev, 0)) - (coalesce(sd.cost, 0) - coalesce(rd.cost, 0)),
          'sstSen', coalesce(sd.sst, 0) - coalesce(rd.sst, 0),
          'roundingSen', coalesce(sd.rounding, 0) - coalesce(rd.rounding, 0),
          'promotionDiscountSen', coalesce(sd.promo, 0),
          'voucherDiscountSen', coalesce(sd.voucher, 0),
          'manualDiscountSen', coalesce(sd.manual, 0),
          'byMethod', (
            select jsonb_object_agg(
              k.m,
              jsonb_build_object(
                'salesSen', coalesce((select sm.total from sm where sm.d = days.d and sm.m = k.m), 0),
                'refundsSen', coalesce((select rm.total from rm where rm.d = days.d and rm.m = k.m), 0)
              )
            )
            from (select t.id as m from payment_types t where t.shop_id = p_shop and t.kind <> 'store_credit'
                  union select 'credit' union select m from sm union select m from rm) k(m)
          )
        )
        order by days.d
      )
      from days
      left join sd on sd.d = days.d
      left join rd on rd.d = days.d
    ),
    '[]'::jsonb
  );
end
$function$;

create or replace function public.sales_summary_core(p_shop uuid, p_from date, p_to date) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$ select public.sales_summary_core(p_shop, p_from, p_to, null::uuid) $$;
revoke execute on function sales_summary_core(uuid, date, date, uuid) from public, anon, authenticated, service_role;

create function public.bo_sales_summary(p_from date, p_to date, p_outlet uuid) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform require_owner();
  perform app.assert_bo_permission('reports');
  perform app.assert_outlet(app.active_shop_id(), p_outlet);
  return sales_summary_core(app.active_shop_id(), p_from, p_to, p_outlet);
end
$$;

CREATE OR REPLACE FUNCTION public.bo_dashboard(p_from date, p_to date, p_time_from text, p_time_to text, p_outlet uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  v_shop uuid := app.active_shop_id();
  v_start timestamptz;
  v_end timestamptz;
  v_tf time;
  v_tt_ex time;
  v_result jsonb;
begin
  perform require_owner();
  perform app.assert_bo_permission('reports');
  perform app.assert_outlet(v_shop, p_outlet);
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
    left join lateral (select sum(qty)::bigint as qty from sale_lines where shop_id = v_shop and sale_id = x.id) l on true
    where x.shop_id = v_shop and (p_outlet is null or x.outlet_id = p_outlet) and x.business_date between p_from and p_to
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
    where r.shop_id = v_shop and (p_outlet is null or r.outlet_id = p_outlet) and not r.is_void
      and not exists (select 1 from sales vs where vs.id = r.sale_id and vs.status = 'voided')
      and r.created_at >= v_start and r.created_at < v_end
      and (r.created_at at time zone 'Asia/Kuala_Lumpur')::time >= v_tf
      and (v_tt_ex is null or (r.created_at at time zone 'Asia/Kuala_Lumpur')::time < v_tt_ex)
    union all
    select 'unpaid', (p.created_at at time zone 'Asia/Kuala_Lumpur')::date,
           extract(hour from p.created_at at time zone 'Asia/Kuala_Lumpur')::int, null,
           p.due_sen::bigint, 0, 0, 0
    from preorders p
    where p.shop_id = v_shop and (p_outlet is null or p.outlet_id = p_outlet) and p.sale_id is null and p.status in ('open', 'ready')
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
    left join variants v on v.id = l.variant_id and v.shop_id = v_shop
    left join categories c on c.id = v.category_id and c.shop_id = v_shop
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
    from lines l left join promotions p on p.id = l.promotion_id and p.shop_id = v_shop
    where l.promotion_id is not null and l.promo > 0
    group by l.promotion_id
  )
  select jsonb_build_object(
    'totals', coalesce((select j from b where gd = 1 and gh = 1 and gm = 1), '{}'::jsonb),
    'byDay', coalesce((select jsonb_agg(jsonb_build_object('date', to_char(d, 'YYYY-MM-DD')) || j order by d) from b where gd = 0), '[]'::jsonb),
    'byHour', coalesce((select jsonb_agg(jsonb_build_object('hour', h) || j order by h) from b where gh = 0), '[]'::jsonb),
    'byMethod', coalesce((select jsonb_agg(jsonb_build_object('method', m, 'name', app.payment_name(v_shop, m)) || j order by m) from b where gm = 0 and m is not null), '[]'::jsonb),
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
$function$;

CREATE OR REPLACE FUNCTION public.bo_sales_series(p_from date, p_to date, p_time_from text, p_time_to text, p_group text, p_item_id text, p_category_id text, p_outlet uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  v_shop uuid := app.active_shop_id();
  v_tf time;
  v_tt_ex time;
  v_start timestamptz;
  v_end timestamptz;
  v_result jsonb;
begin
  perform require_owner();
  perform app.assert_bo_permission('reports');
  perform app.assert_outlet(v_shop, p_outlet);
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
    where x.shop_id = v_shop and (p_outlet is null or x.outlet_id = p_outlet) and x.status = 'completed'
      and x.business_date between p_from and p_to
      and (x.created_at at time zone 'Asia/Kuala_Lumpur')::time >= v_tf
      and (v_tt_ex is null or (x.created_at at time zone 'Asia/Kuala_Lumpur')::time < v_tt_ex)
  ),
  r as (
    select s.d, s.h, s.w, s.id as sale_id, s.total as sen, coalesce(l.qty, 0)::bigint as qty
    from s
    left join lateral (select sum(qty)::bigint as qty from sale_lines where shop_id = v_shop and sale_id = s.id) l on true
    where p_item_id is null and p_category_id is null
    union all
    select s.d, s.h, s.w, s.id, l.net_sen::bigint, l.qty::bigint
    from s
    join sale_lines l on l.sale_id = s.id
    left join variants v on v.id = l.variant_id and v.shop_id = v_shop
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
    left join lateral (select sum(qty)::bigint as qty from refund_lines where shop_id = v_shop and refund_id = f.id) rl on true
    where f.shop_id = v_shop and (p_outlet is null or f.outlet_id = p_outlet) and p_item_id is null and p_category_id is null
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
    left join variants v on v.id = l.variant_id and v.shop_id = v_shop
    where f.shop_id = v_shop and (p_outlet is null or f.outlet_id = p_outlet)
      and ((p_item_id is not null and l.variant_id = p_item_id)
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
$function$;

CREATE OR REPLACE FUNCTION public.bo_search_sales(p_from date, p_to date, p_text text, p_refunded_only boolean, p_limit integer, p_offset integer, p_method text, p_status text, p_outlet uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  v_shop uuid := app.active_shop_id();
  v_start timestamptz;
  v_end timestamptz;
  v_limit integer := least(200, greatest(1, coalesce(p_limit, 50)));
  v_offset integer := greatest(0, coalesce(p_offset, 0));
  v_like text;
  v_rows jsonb;
  v_found integer;
begin
  perform require_owner();
  perform app.assert_bo_permission('reports');
  perform app.assert_outlet(v_shop, p_outlet);
  if p_from is not null and p_to is not null and p_to < p_from then
    raise exception 'rejected: bad range';
  end if;
  if p_from is not null then
    v_start := p_from::timestamp at time zone 'Asia/Kuala_Lumpur';
  end if;
  if p_to is not null then
    v_end := (p_to + 1)::timestamp at time zone 'Asia/Kuala_Lumpur';
  end if;
  if nullif(btrim(coalesce(p_text, '')), '') is not null then
    v_like := '%' || replace(replace(replace(btrim(p_text), '\', '\\'), '%', '\%'), '_', '\_') || '%';
  end if;

  -- One row more than the page, to learn whether there is a next page.
  with found as (
    select s.*, row_number() over (order by s.created_at desc, s.id desc) as rn
    from (
      select x.* from sales x
      where x.shop_id = v_shop and (p_outlet is null or x.outlet_id = p_outlet)
        and (v_start is null or x.created_at >= v_start)
        and (v_end is null or x.created_at < v_end)
        and (p_method is null or x.payment_method = p_method)
        and (p_status is null
             or (p_status = 'flagged' and cardinality(x.review_flags) > 0)
             or (p_status <> 'flagged' and x.status = p_status))
        and (v_like is null
             or x.receipt_no ilike v_like
             or x.voucher_code ilike v_like
             or exists (select 1 from sale_lines l
                        where l.sale_id = x.id and (l.item_name ilike v_like or l.variant_name ilike v_like)))
        and (not coalesce(p_refunded_only, false) or exists (select 1 from refunds r where r.sale_id = x.id))
      order by x.created_at desc, x.id desc
      limit v_limit + 1 offset v_offset
    ) s
  )
  select coalesce(jsonb_agg(
           (to_jsonb(f) - 'rn')
           || jsonb_build_object('refunded_sen',
                (select coalesce(sum(r.total_sen), 0)::bigint from refunds r where r.sale_id = f.id))
           order by f.rn) filter (where f.rn <= v_limit), '[]'::jsonb),
         count(*)::integer
    into v_rows, v_found
  from found f;

  return jsonb_build_object('rows', v_rows, 'hasMore', v_found > v_limit);
end
$function$;

CREATE OR REPLACE FUNCTION public.report_snapshot(p_shop uuid, p_date date, p_now timestamp with time zone DEFAULT now())
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  v_start timestamptz;
  v_end timestamptz;
  v_summary jsonb;
  v_zero jsonb := jsonb_build_object('salesSen', 0, 'refundsSen', 0);
  v_multi boolean;
  v_outlets jsonb;
begin
  if p_date is null then
    raise exception 'rejected: bad date';
  end if;
  v_start := p_date::timestamp at time zone 'Asia/Kuala_Lumpur';
  v_end := (p_date + 1)::timestamp at time zone 'Asia/Kuala_Lumpur';

  v_summary := sales_summary_core(p_shop, p_date, p_date) -> 0;
  if v_summary is null then
    v_summary := jsonb_build_object(
      'date', to_char(p_date, 'YYYY-MM-DD'),
      'salesSen', 0, 'salesCount', 0, 'refundsSen', 0, 'refundsCount', 0, 'netSen', 0,
      'revenueSen', 0, 'costSen', 0, 'profitSen', 0, 'sstSen', 0, 'roundingSen', 0,
      'promotionDiscountSen', 0, 'voucherDiscountSen', 0, 'manualDiscountSen', 0,
      'byMethod', coalesce((select jsonb_object_agg(t.id, v_zero) from payment_types t where t.shop_id = p_shop and t.kind <> 'store_credit'), '{}'::jsonb)
    );
  end if;

  -- More than one outlet: the one daily report also carries each outlet's own sales split, and stock alerts name the outlet.
  v_multi := (select count(*) from outlets o
               where o.shop_id = p_shop
                 and (o.active or exists (select 1 from sales s where s.shop_id = p_shop and s.outlet_id = o.id and s.business_date = p_date))) > 1;
  if v_multi then
    select coalesce(jsonb_agg(jsonb_build_object(
             'id', o.id, 'name', o.name, 'isDefault', o.is_default,
             'summary', coalesce(sales_summary_core(p_shop, p_date, p_date, o.id) -> 0,
                                 jsonb_build_object('date', to_char(p_date, 'YYYY-MM-DD'), 'salesSen', 0, 'salesCount', 0,
                                                    'refundsSen', 0, 'refundsCount', 0, 'netSen', 0)))
             order by o.sort_order, o.name, o.id), '[]'::jsonb)
      into v_outlets
      from outlets o
     where o.shop_id = p_shop
       and (o.active or exists (select 1 from sales s where s.shop_id = p_shop and s.outlet_id = o.id and s.business_date = p_date));
  end if;
  return case when v_multi then jsonb_build_object('outlets', v_outlets) else '{}'::jsonb end || jsonb_build_object(
    'date', to_char(p_date, 'YYYY-MM-DD'),
    'generatedAt', report_iso(p_now),
    'business', jsonb_build_object(
      'name', coalesce((select business_name from settings where id = 'settings' and shop_id = p_shop), ''),
      'sstEnabled', coalesce((select sst_enabled from settings where id = 'settings' and shop_id = p_shop), false)),
    'summary', v_summary,
    -- The names the report prints for each method id.
    'paymentTypes', coalesce((
      select jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name, 'kind', t.kind) order by t.sort_order, t.id)
      from payment_types t where t.shop_id = p_shop), '[]'::jsonb),
    -- top_items_core names a line "Item Variant" (the back office); the report writes "Item - Variant"
    -- everywhere, like the stock lists.
    'topItems', coalesce((
      select jsonb_agg(t.e || jsonb_build_object('name', coalesce(n.name, t.e ->> 'name')) order by t.ord)
      from jsonb_array_elements(top_items_core(p_shop, p_date, p_date, 5)) with ordinality as t(e, ord)
      left join lateral (
        -- the names as printed on that day's sale lines, like top_items_core, only with the dash
        select max(l.item_name || ' - ' || l.variant_name) as name
        from sale_lines l join sales sl on sl.id = l.sale_id
        where l.variant_id = t.e ->> 'variantId' and sl.shop_id = p_shop and sl.business_date = p_date
      ) n on true
    ), '[]'::jsonb),
    'manualDiscounts', coalesce((
      select jsonb_agg(
        jsonb_build_object('receiptNo', s.receipt_no, 'sen', s.manual_discount_sen, 'reasons', to_jsonb(s.manual_discount_reasons))
        order by s.created_at, s.id)
      from sales s where s.shop_id = p_shop and s.business_date = p_date and s.manual_discount_sen > 0
    ), '[]'::jsonb),
    'preorders', jsonb_build_object(
      'takenCount', (select count(*) from preorders p where p.shop_id = p_shop and p.created_at >= v_start and p.created_at < v_end),
      'takenSen', coalesce((
        select sum(s.total_sen)::bigint from preorders p join sales s on s.id = p.sale_id
        where p.shop_id = p_shop and p.created_at >= v_start and p.created_at < v_end), 0),
      'collectedCount', (
        select count(distinct m.ref_id) from stock_movements m
        where m.shop_id = p_shop and m.type = 'preorder_collect' and m.ref_id is not null and m.created_at >= v_start and m.created_at < v_end),
      'cancelledCount', (
        select count(*) from preorders p
        where p.shop_id = p_shop and p.status = 'cancelled' and p.updated_at >= v_start and p.updated_at < v_end)
    ),
    -- Shifts as they stood at the end of the day: one that opened later is left out, and one that closed
    -- after the day ended still counts as open (no counted cash yet), so a past day never changes
    -- because of what happened afterwards.
    -- Which shifts: only those that overlap the day (opened before its end, and still open or closed
    -- after its start), so old shifts are never listed. Cash movements: each listed shift's own, in full
    -- up to the end of the day (no lower bound), so an overnight shift shows the cash in and out of the
    -- evening before as well; its expected and counted cash cover the whole shift too.
    'shifts', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'id', sh.id,
          'openedAt', report_iso(sh.opened_at),
          'closedAt', case when sh.closed_at is null or sh.closed_at >= v_end then null else to_jsonb(report_iso(sh.closed_at)) end,
          'openedBy', coalesce(st.name, sh.opened_by),
          'openingFloatSen', sh.opening_float_sen,
          'cashInSen', coalesce((select sum(c.sen) from cash_movements c
                                 where c.shift_id = sh.id and c.kind = 'cash_in' and c.created_at < v_end), 0)::bigint,
          'cashOutSen', coalesce((select sum(c.sen) from cash_movements c
                                  where c.shift_id = sh.id and c.kind = 'cash_out' and c.created_at < v_end), 0)::bigint,
          'expectedCashSen', case when sh.closed_at is null or sh.closed_at >= v_end then null else to_jsonb(sh.expected_cash_sen) end,
          'countedCashSen', case when sh.closed_at is null or sh.closed_at >= v_end then null else to_jsonb(sh.counted_cash_sen) end
        )
        order by sh.opened_at, sh.id)
      from shifts sh left join staff st on st.shop_id = p_shop and st.id = sh.opened_by
      where sh.shop_id = p_shop and sh.opened_at < v_end
        and (sh.closed_at is null or sh.closed_at >= v_start)
    ), '[]'::jsonb),
    'openShift', exists (
      select 1 from shifts where shop_id = p_shop and opened_at < v_end and (closed_at is null or closed_at >= v_end)
    ),
    'stock', jsonb_build_object(
      'wastage', coalesce((
        select jsonb_agg(
          jsonb_build_object('item', i.name || ' - ' || v.name, 'qty', abs(m.qty),
                             'costSen', abs(app.movement_cost_sen(m.qty, coalesce(m.unit_cost_sen, 0), v.sold_by)), 'reason', m.reason)
          order by m.created_at, m.id)
        from stock_movements m join variants v on v.id = m.variant_id join items i on i.id = v.item_id
        where m.shop_id = p_shop and m.type = 'disposal' and m.created_at >= v_start and m.created_at < v_end
      ), '[]'::jsonb),
      'markdowns', coalesce((
        select jsonb_agg(jsonb_build_object('item', i.name || ' - ' || v.name, 'qty', abs(m.qty)) order by m.created_at, m.id)
        from stock_movements m join variants v on v.id = m.variant_id join items i on i.id = v.item_id
        where m.shop_id = p_shop and m.type = 'markdown_out' and m.created_at >= v_start and m.created_at < v_end
      ), '[]'::jsonb),
      'stockIns', coalesce((
        select jsonb_agg(
          jsonb_build_object('item', i.name || ' - ' || v.name, 'type', m.type, 'qty', m.qty,
                             'costSen', app.movement_cost_sen(m.qty, coalesce(m.unit_cost_sen, 0), v.sold_by))
          order by m.created_at, m.id)
        from stock_movements m join variants v on v.id = m.variant_id join items i on i.id = v.item_id
        where m.shop_id = p_shop and m.type in ('supplier_in', 'baked_in') and m.created_at >= v_start and m.created_at < v_end
      ), '[]'::jsonb),
      'low', coalesce((
        select jsonb_agg(
          jsonb_build_object('item', l.item_name || ' - ' || l.name || case when v_multi then ' @ ' || l.outlet_name else '' end, 'available', l.available, 'threshold', l.low_stock_threshold)
          order by l.item_name, l.name, l.variant_id, l.outlet_name)
        from stock_levels_by_outlet l where l.shop_id = p_shop and l.active and l.low and l.on_hand >= 0
      ), '[]'::jsonb),
      'negative', coalesce((
        select jsonb_agg(
          jsonb_build_object('item', l.item_name || ' - ' || l.name || case when v_multi then ' @ ' || l.outlet_name else '' end, 'onHand', l.on_hand)
          order by l.item_name, l.name, l.variant_id, l.outlet_name)
        from stock_levels_by_outlet l where l.shop_id = p_shop and l.active and l.on_hand < 0
      ), '[]'::jsonb)
    ),
    'devices', coalesce((
      select jsonb_agg(
        jsonb_build_object('deviceId', d.device_id, 'reportedAt', report_iso(d.reported_at),
                           'pendingActions', d.pending_actions, 'problems', d.problems)
        order by d.device_id)
      from device_status d where d.shop_id = p_shop
    ), '[]'::jsonb),
    'detail', jsonb_build_object(
      'saleLines', coalesce((
        select jsonb_agg(x.j order by x.ts, x.kind, x.id, x.idx)
        from (
          select s.created_at as ts, 'sale'::text as kind, s.id as id, l.line_index as idx,
                 jsonb_build_object(
                   'kind', 'sale', 'id', s.id, 'receiptNo', s.receipt_no,
                   'date', to_char(s.business_date, 'YYYY-MM-DD'),
                   'time', to_char(s.created_at at time zone 'Asia/Kuala_Lumpur', 'HH24:MI:SS'),
                   'lineIndex', l.line_index, 'item', l.item_name, 'variant', l.variant_name,
                   'qty', l.qty, 'unitPriceSen', l.unit_price_sen, 'grossSen', l.gross_sen,
                   'discountSen', l.promotion_discount_sen + l.manual_discount_sen + l.cart_discount_sen,
                   'discountReason', l.manual_discount_reason,
                   'netSen', l.net_sen, 'sstSen', l.sst_sen, 'costSen', l.unit_cost_sen::bigint * l.qty,
                   'status', s.status) as j
          from sale_lines l join sales s on s.id = l.sale_id
          where s.shop_id = p_shop and s.business_date = p_date
          union all
          select r.created_at, 'refund', r.id, sl.line_index,
                 jsonb_build_object(
                   'kind', 'refund', 'id', r.id, 'receiptNo', s.receipt_no,
                   'date', to_char(r.created_at at time zone 'Asia/Kuala_Lumpur', 'YYYY-MM-DD'),
                   'time', to_char(r.created_at at time zone 'Asia/Kuala_Lumpur', 'HH24:MI:SS'),
                   'lineIndex', sl.line_index, 'item', sl.item_name, 'variant', sl.variant_name,
                   'qty', -rl.qty, 'unitPriceSen', sl.unit_price_sen, 'grossSen', 0,
                   'discountSen', 0, 'discountReason', null,
                   'netSen', -rl.net_sen, 'sstSen', -rl.sst_sen, 'costSen', -rl.cost_sen::bigint,
                   'status', case when r.is_void then 'void' else 'refund' end)
          from refund_lines rl
          join refunds r on r.id = rl.refund_id
          join sale_lines sl on sl.id = rl.sale_line_id
          join sales s on s.id = r.sale_id
          where r.shop_id = p_shop and r.created_at >= v_start and r.created_at < v_end
        ) x
      ), '[]'::jsonb),
      'payments', coalesce((
        select jsonb_agg(x.j order by x.ts, x.kind, x.id)
        from (
          select s.created_at as ts, 'sale'::text as kind, s.id as id,
                 jsonb_build_object(
                   'kind', 'sale', 'id', s.id, 'receiptNo', s.receipt_no,
                   'date', to_char(s.business_date, 'YYYY-MM-DD'),
                   'time', to_char(s.created_at at time zone 'Asia/Kuala_Lumpur', 'HH24:MI:SS'),
                   'method', s.payment_method, 'methodName', app.payment_name(p_shop, s.payment_method),
                   'subtotalSen', s.subtotal_sen,
                   'discountSen', s.promotion_discount_sen + s.voucher_discount_sen + s.manual_discount_sen,
                   'sstSen', s.sst_sen, 'roundingSen', s.rounding_adjustment_sen, 'totalSen', s.total_sen,
                   'staff', coalesce(st.name, s.staff_id), 'reason', null, 'status', s.status) as j
          from sales s left join staff st on st.shop_id = p_shop and st.id = s.staff_id
          where s.shop_id = p_shop and s.business_date = p_date
          union all
          select r.created_at, 'refund', r.id,
                 jsonb_build_object(
                   'kind', 'refund', 'id', r.id, 'receiptNo', s.receipt_no,
                   'date', to_char(r.created_at at time zone 'Asia/Kuala_Lumpur', 'YYYY-MM-DD'),
                   'time', to_char(r.created_at at time zone 'Asia/Kuala_Lumpur', 'HH24:MI:SS'),
                   'method', r.method, 'methodName', app.payment_name(p_shop, r.method),
                   'subtotalSen', -r.total_before_rounding_sen, 'discountSen', 0,
                   'sstSen', -coalesce((select sum(rl.sst_sen) from refund_lines rl where rl.refund_id = r.id), 0)::bigint,
                   'roundingSen', -r.rounding_adjustment_sen, 'totalSen', -r.total_sen,
                   'staff', coalesce(st.name, r.staff_id), 'reason', r.reason,
                   'status', case when r.is_void then 'void' else 'refund' end)
          from refunds r join sales s on s.id = r.sale_id left join staff st on st.shop_id = p_shop and st.id = r.staff_id
          where r.shop_id = p_shop and r.created_at >= v_start and r.created_at < v_end
        ) x
      ), '[]'::jsonb),
      'stockMovements', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'id', m.id,
            'date', to_char(m.created_at at time zone 'Asia/Kuala_Lumpur', 'YYYY-MM-DD'),
            'time', to_char(m.created_at at time zone 'Asia/Kuala_Lumpur', 'HH24:MI:SS'),
            'item', i.name || ' - ' || v.name, 'type', m.type, 'qty', m.qty,
            'unitCostSen', m.unit_cost_sen,
            'costSen', case when m.unit_cost_sen is null then null else to_jsonb(app.movement_cost_sen(m.qty, m.unit_cost_sen, v.sold_by)) end,
            'supplier', m.supplier_name, 'reason', m.reason,
            'staff', coalesce(st.name, m.staff_id), 'refId', m.ref_id)
          order by m.created_at, m.id)
        from stock_movements m
        join variants v on v.id = m.variant_id
        join items i on i.id = v.item_id
        left join staff st on st.shop_id = p_shop and st.id = m.staff_id
        where m.shop_id = p_shop and m.created_at >= v_start and m.created_at < v_end
      ), '[]'::jsonb)
    )
  );
end
$function$;

revoke execute on function bo_sales_summary(date, date, uuid), bo_dashboard(date, date, text, text, uuid),
  bo_sales_series(date, date, text, text, text, text, text, uuid),
  bo_search_sales(date, date, text, boolean, integer, integer, text, text, uuid) from public, anon, authenticated;
grant execute on function bo_sales_summary(date, date, uuid), bo_dashboard(date, date, text, text, uuid),
  bo_sales_series(date, date, text, text, text, text, text, uuid),
  bo_search_sales(date, date, text, boolean, integer, integer, text, text, uuid) to authenticated;

-- report_snapshot keeps its grant (service role only); create or replace keeps it.
select app.apply_permission_gates();
select app.assert_permission_gates();
