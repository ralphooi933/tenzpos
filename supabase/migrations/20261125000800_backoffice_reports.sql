-- Dashboard reports. Both bo_* functions are owner-only and read-only.
-- The sums live in sales_summary_core and top_items_core (no API access, no owner check) so the
-- daily report (service role) reads the same figures; the bo_* functions are the owner-checked wrappers.
-- Days are Asia/Kuala_Lumpur days. A sale counts on its business_date; a refund (a void is one) on
-- the MYT date of its created_at. Profit = line net - line cost, less the same for refunded lines;
-- SST, rounding and wastage are not in it.

-- One object per MYT day in [p_from, p_to] that has a sale or a refund, in date order.
create function sales_summary_core(p_from date, p_to date) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp
as $$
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
          from sale_lines group by sale_id
        ) l on l.sale_id = x.id
        where x.business_date between p_from and p_to
      ),
      r as (
        select x.id, (x.created_at at time zone 'Asia/Kuala_Lumpur')::date as d, x.method as m, x.total_sen,
               x.rounding_adjustment_sen,
               coalesce(l.rev, 0) as rev, coalesce(l.cost, 0) as cost, coalesce(l.sst, 0) as sst
        from refunds x
        left join (
          select refund_id, sum(net_sen)::bigint as rev, sum(cost_sen)::bigint as cost, sum(sst_sen)::bigint as sst
          from refund_lines group by refund_id
        ) l on l.refund_id = x.id
        where x.created_at >= v_start and x.created_at < v_end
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
            from (values ('cash'), ('duitnow'), ('tng'), ('card')) k(m)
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
$$;

-- Best sellers by units: sold in [p_from, p_to] (by business date), less the units of refunds made
-- in the range. Items at zero or below are left out. Ties: more net sen first, then variant id.
create function top_items_core(p_from date, p_to date, p_limit integer default 5) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp
as $$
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
  if p_limit is null or p_limit < 1 or p_limit > 100 then
    raise exception 'rejected: bad limit';
  end if;
  v_start := p_from::timestamp at time zone 'Asia/Kuala_Lumpur';
  v_end := (p_to + 1)::timestamp at time zone 'Asia/Kuala_Lumpur';

  return coalesce(
    (
      with moved as (
        select l.variant_id, l.item_name || ' ' || l.variant_name as name, l.qty::bigint as qty, l.net_sen::bigint as net
        from sale_lines l join sales s on s.id = l.sale_id
        where s.business_date between p_from and p_to
        union all
        select l.variant_id, l.item_name || ' ' || l.variant_name, -rl.qty::bigint, -rl.net_sen::bigint
        from refund_lines rl
        join refunds r on r.id = rl.refund_id
        join sale_lines l on l.id = rl.sale_line_id
        where r.created_at >= v_start and r.created_at < v_end
      ),
      agg as (
        select variant_id, max(name) as name, sum(qty) as qty, sum(net) as net
        from moved group by variant_id
        having sum(qty) > 0
      ),
      picked as (
        select * from agg order by qty desc, net desc, variant_id limit p_limit
      )
      select jsonb_agg(
        jsonb_build_object('variantId', variant_id, 'name', name, 'qty', qty, 'netSen', net)
        order by qty desc, net desc, variant_id
      )
      from picked
    ),
    '[]'::jsonb
  );
end
$$;

create function bo_sales_summary(p_from date, p_to date) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp
as $$
begin
  perform require_owner();
  return sales_summary_core(p_from, p_to);
end
$$;

create function bo_top_items(p_from date, p_to date, p_limit integer default 5) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp
as $$
begin
  perform require_owner();
  return top_items_core(p_from, p_to, p_limit);
end
$$;

revoke execute on function sales_summary_core(date, date) from public, anon, authenticated, service_role;
revoke execute on function top_items_core(date, date, integer) from public, anon, authenticated, service_role;
revoke execute on function bo_sales_summary(date, date) from public, anon;
revoke execute on function bo_top_items(date, date, integer) from public, anon;
grant execute on function bo_sales_summary(date, date) to authenticated;
grant execute on function bo_top_items(date, date, integer) to authenticated;
