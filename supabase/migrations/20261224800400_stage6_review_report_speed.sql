-- Two reports whose time would grow with the whole history. No figure changes.

-- The sales summary reads only the lines of the period's sales and refunds, instead of totalling every line of the shop
-- before picking the period.
select app.patch_function_text('public.sales_summary_core(uuid,date,date,uuid)'::regprocedure,
$f$        left join (
          select sale_id, sum(net_sen)::bigint as rev, sum(unit_cost_sen::bigint * qty) as cost
          from sale_lines where shop_id = p_shop group by sale_id
        ) l on l.sale_id = x.id$f$,
$f$        left join lateral (
          select sum(net_sen)::bigint as rev, sum(unit_cost_sen::bigint * qty) as cost
          from sale_lines where shop_id = p_shop and sale_id = x.id
        ) l on true$f$);
select app.patch_function_text('public.sales_summary_core(uuid,date,date,uuid)'::regprocedure,
$f$        left join (
          select refund_id, sum(net_sen)::bigint as rev, sum(cost_sen)::bigint as cost, sum(sst_sen)::bigint as sst
          from refund_lines where shop_id = p_shop group by refund_id
        ) l on l.refund_id = x.id$f$,
$f$        left join lateral (
          select sum(net_sen)::bigint as rev, sum(cost_sen)::bigint as cost, sum(sst_sen)::bigint as sst
          from refund_lines where shop_id = p_shop and refund_id = x.id
        ) l on true$f$);

-- The deposits report keeps one running total per outlet instead of adding up all earlier events again for every row.
create or replace function app.report_deposits(p_shop uuid, p_from date, p_to date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with agg as (
    select (v.created_at at time zone 'Asia/Kuala_Lumpur')::date as d, v.outlet_id,
      coalesce(sum(v.sen) filter (where v.kind = 'taken'), 0)::bigint as taken,
      coalesce(sum(v.sen) filter (where v.kind = 'applied' and not v.conflict), 0)::bigint as applied,
      coalesce(sum(v.sen) filter (where v.kind = 'refunded'), 0)::bigint as refunded,
      coalesce(sum(v.sen) filter (where v.kind = 'forfeited' and not v.conflict), 0)::bigint as forfeited,
      sum(case when v.kind = 'taken' then v.sen when v.conflict then 0 else -v.sen end)::bigint as change,
      count(*) filter (where v.conflict) as conflicts
    from deposit_events v
    where v.shop_id = p_shop and (p_outlet is null or v.outlet_id = p_outlet) and v.created_at < app.myt_start(p_to + 1)
    group by 1, 2
  ),
  run as (
    select agg.*, (sum(change) over (partition by outlet_id order by d))::bigint as held from agg
  )
  select app.rep_rows(jsonb_agg(jsonb_build_object(
           'key', a.d::text || ':' || a.outlet_id::text, 'date', to_char(a.d, 'YYYY-MM-DD'), 'outlet', coalesce(o.name, ''),
           'takenSen', a.taken, 'appliedSen', a.applied, 'refundedSen', a.refunded, 'forfeitedSen', a.forfeited,
           'heldSen', a.held, 'conflicts', a.conflicts) order by a.d, o.name))
  from run a left join outlets o on o.shop_id = p_shop and o.id = a.outlet_id
  where a.d >= p_from
$$;
revoke all on function app.report_deposits(uuid, date, date, uuid) from public, anon, authenticated;

select app.apply_permission_gates();
