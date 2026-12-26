-- A weighed movement is costed as a whole.
--
-- Every stock movement of a weighed variant carries the variant's own cost (per kg, or per 100 g) as its unit cost, and the
-- cost of a movement is grams x cost / grams-per-unit rounded half up ONCE (src/domain/weight.ts movementCostSen). A weighed sale
-- LINE carries its whole-line cost (unit_cost_sen x qty 1), which refunds and the profit figures use unchanged. (Rounding the
-- cost to whole sen per gram instead would make RM1.00/kg cost 0.)

create function app.movement_cost_sen(p_qty bigint, p_unit_cost integer, p_sold_by text) returns bigint
language sql immutable set search_path = pg_catalog, public, pg_temp
as $$
  select case
    when p_sold_by in ('kg', '100g') then
      case when p_qty < 0 then -1 else 1 end
      * ((abs(p_qty) * p_unit_cost + (case p_sold_by when 'kg' then 500 else 50 end)) / (case p_sold_by when 'kg' then 1000 else 100 end))
    else p_qty * p_unit_cost
  end
$$;
revoke all on function app.movement_cost_sen(bigint, integer, text) from public, anon, authenticated;

select app.patch_function_text('public.report_snapshot(uuid,date,timestamptz)'::regprocedure,
$old$'costSen', abs(m.qty)::bigint * coalesce(m.unit_cost_sen, 0), 'reason', m.reason)$old$,
$new$'costSen', abs(app.movement_cost_sen(m.qty, coalesce(m.unit_cost_sen, 0), v.sold_by)), 'reason', m.reason)$new$);
select app.patch_function_text('public.report_snapshot(uuid,date,timestamptz)'::regprocedure,
$old$'costSen', m.qty::bigint * coalesce(m.unit_cost_sen, 0))$old$,
$new$'costSen', app.movement_cost_sen(m.qty, coalesce(m.unit_cost_sen, 0), v.sold_by))$new$);
select app.patch_function_text('public.report_snapshot(uuid,date,timestamptz)'::regprocedure,
$old$to_jsonb(m.qty::bigint * m.unit_cost_sen)$old$,
$new$to_jsonb(app.movement_cost_sen(m.qty, m.unit_cost_sen, v.sold_by))$new$);

select app.apply_permission_gates();
