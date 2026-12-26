-- Deposits in the figures. Sales, tax and profit are untouched (a deposit is not a sale until the bill that uses
-- it). What changes: the split by payment method, where the part of a bill a deposit paid is listed as 'Deposit' and not as
-- money of the method that took the balance; a deposits line in the daily report; and the deposits report.

grant select on deposits, deposit_events to authenticated;

select app.patch_function_text('app.payment_name(uuid,text)'::regprocedure,
$f$when 'credit' then 'Store credit' end,$f$,
$f$when 'credit' then 'Store credit' when 'deposit' then 'Deposit' end,$f$);

-- sales_summary_core's byMethod (sales only: refunds keep the method the money went back by).
select app.patch_function_text('public.sales_summary_core(uuid,date,date,uuid)'::regprocedure,
$f$x.service_charge_sen as sc,$f$,
$f$x.service_charge_sen as sc, x.deposit_sen as dep,$f$);
select app.patch_function_text('public.sales_summary_core(uuid,date,date,uuid)'::regprocedure,
$f$sm as (select d, m, sum(total_sen)::bigint as total from s group by d, m),$f$,
$f$sm as (
        select d, m, sum(total_sen - dep)::bigint as total from s group by d, m
        union all
        select d, 'deposit', sum(dep)::bigint from s where dep > 0 group by d
      ),$f$);

-- The same split for the dashboard's payment methods, over the same window.
create function app.dashboard_deposit_split(p_result jsonb, p_shop uuid, p_from date, p_to date, p_time_from text,
                                            p_time_to text, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with d as (
    select x.payment_method as m, sum(x.deposit_sen)::bigint as sen
    from sales x
    where x.shop_id = p_shop and x.deposit_sen > 0 and x.status = 'completed' and (p_outlet is null or x.outlet_id = p_outlet)
      and x.business_date between p_from and p_to
      and (x.created_at at time zone 'Asia/Kuala_Lumpur')::time >= p_time_from::time
      and (p_time_to::time >= '23:59'::time
           or (x.created_at at time zone 'Asia/Kuala_Lumpur')::time < p_time_to::time + interval '1 minute')
    group by x.payment_method
  )
  select case when not exists (select 1 from d) then p_result else
    jsonb_set(p_result, '{byMethod}',
      coalesce((select jsonb_agg(
                  case when d.sen is null then e.j
                       else jsonb_set(e.j, '{billNettSen}', to_jsonb((e.j ->> 'billNettSen')::bigint - d.sen)) end order by e.i)
                from jsonb_array_elements(p_result -> 'byMethod') with ordinality e(j, i)
                left join d on d.m = e.j ->> 'method'), '[]'::jsonb)
      || jsonb_build_array(jsonb_build_object('method', 'deposit', 'name', 'Deposit', 'billCount', 0,
           'billNettSen', (select sum(sen)::bigint from d), 'itemCount', 0, 'discountSen', 0, 'sstSen', 0,
           'serviceChargeSen', 0, 'voidCount', 0, 'refundsSen', 0, 'refundCount', 0, 'unpaidCount', 0, 'unpaidSen', 0)))
  end
$$;

select app.patch_function_text('public.bo_dashboard(date,date,text,text,uuid)'::regprocedure,
$f$  return v_result;$f$,
$f$  return app.dashboard_deposit_split(v_result, v_shop, p_from, p_to, p_time_from, p_time_to, p_outlet);$f$);
select app.patch_function_text('public.bo_dashboard(date,date,text,text)'::regprocedure,
$f$  return v_result;$f$,
$f$  return app.dashboard_deposit_split(v_result, v_shop, p_from, p_to, p_time_from, p_time_to, null);$f$);

-- Sales by payment method (the report library). A bill paid wholly by its deposit counts under Deposit.
create or replace function app.report_sales_by_payment(p_shop uuid, p_from date, p_to date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with dep as (
    select s.payment_method as method, s.total_sen, s.deposit_sen
    from sales s
    where s.shop_id = p_shop and s.deposit_sen > 0 and s.business_date between p_from and p_to
      and (p_outlet is null or s.outlet_id = p_outlet)
  ),
  ev as (
    select e.kind, e.method, e.total from app.rep_events(p_shop, p_from, p_to, p_outlet) e
    union all
    select 'part', method, -deposit_sen::bigint from dep
    union all
    select 'part', 'deposit', deposit_sen::bigint from dep
    union all
    -- A fully covered bill is counted once, under Deposit.
    select x.kind, x.method, 0::bigint from dep
      cross join lateral (values ('uncount', dep.method), ('sale', 'deposit')) x (kind, method)
      where dep.deposit_sen = dep.total_sen
  ),
  agg as (
    select method, count(*) filter (where kind = 'sale') - count(*) filter (where kind = 'uncount') as sales,
           coalesce(sum(total) filter (where kind in ('sale', 'part')), 0)::bigint as sales_sen,
           count(*) filter (where kind = 'refund') as refunds,
           coalesce(-sum(total) filter (where kind = 'refund'), 0)::bigint as refunded,
           sum(total)::bigint as net
    from ev group by method
  )
  select app.rep_rows(jsonb_agg(jsonb_build_object(
           'key', method, 'method', app.payment_name(p_shop, method), 'sales', sales, 'salesSen', sales_sen,
           'refunds', refunds, 'refundedSen', refunded, 'netSen', net) order by net desc, method))
  from agg
  where sales <> 0 or sales_sen <> 0 or refunds <> 0
$$;

-- Deposits per day and outlet: what came in, what was used, given back or kept, and what was still held that evening.
create function app.report_deposits(p_shop uuid, p_from date, p_to date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with e as (
    select (v.created_at at time zone 'Asia/Kuala_Lumpur')::date as d, v.outlet_id, v.kind, v.sen::bigint as sen, v.conflict
    from deposit_events v
    where v.shop_id = p_shop and (p_outlet is null or v.outlet_id = p_outlet) and v.created_at < app.myt_start(p_to + 1)
  ),
  agg as (
    select d, outlet_id,
      coalesce(sum(sen) filter (where kind = 'taken'), 0)::bigint as taken,
      coalesce(sum(sen) filter (where kind = 'applied' and not conflict), 0)::bigint as applied,
      coalesce(sum(sen) filter (where kind = 'refunded'), 0)::bigint as refunded,
      coalesce(sum(sen) filter (where kind = 'forfeited' and not conflict), 0)::bigint as forfeited,
      count(*) filter (where conflict) as conflicts
    from e group by d, outlet_id
  )
  select app.rep_rows(jsonb_agg(jsonb_build_object(
           'key', a.d::text || ':' || a.outlet_id::text, 'date', to_char(a.d, 'YYYY-MM-DD'), 'outlet', coalesce(o.name, ''),
           'takenSen', a.taken, 'appliedSen', a.applied, 'refundedSen', a.refunded, 'forfeitedSen', a.forfeited,
           'heldSen', (select coalesce(sum(case when e.kind = 'taken' then e.sen when e.conflict then 0 else -e.sen end), 0)
                       from e where e.outlet_id = a.outlet_id and e.d <= a.d)::bigint,
           'conflicts', a.conflicts) order by a.d, o.name))
  from agg a left join outlets o on o.shop_id = p_shop and o.id = a.outlet_id
  where a.d >= p_from
$$;

-- The daily report's deposits line, only on a day something happened to a deposit or one is held.
create function app.snapshot_deposits(p_shop uuid, p_date date) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  with r as (
    select x from jsonb_array_elements(app.report_deposits(p_shop, '2000-01-01', p_date, null) -> 'rows') x
  ),
  day as (
    select coalesce(sum((x ->> 'takenSen')::bigint), 0)::bigint as taken,
           coalesce(sum((x ->> 'appliedSen')::bigint), 0)::bigint as applied,
           coalesce(sum((x ->> 'refundedSen')::bigint), 0)::bigint as refunded,
           coalesce(sum((x ->> 'forfeitedSen')::bigint), 0)::bigint as forfeited
    from r where x ->> 'date' = to_char(p_date, 'YYYY-MM-DD')
  ),
  held as (
    select coalesce(sum(case when v.kind = 'taken' then v.sen when v.conflict then 0 else -v.sen end), 0)::bigint as sen
    from deposit_events v where v.shop_id = p_shop and v.created_at < app.myt_start(p_date + 1)
  )
  select case when day.taken + day.applied + day.refunded + day.forfeited + held.sen = 0 then '{}'::jsonb
              else jsonb_build_object('deposits', jsonb_build_object('takenSen', day.taken, 'appliedSen', day.applied,
                     'refundedSen', day.refunded, 'forfeitedSen', day.forfeited, 'heldSen', held.sen)) end
  from day, held
$$;

select app.patch_function_text('public.report_snapshot(uuid,date,timestamptz)'::regprocedure,
$f$  return case when v_multi then$f$,
$f$  return app.snapshot_deposits(p_shop, p_date) || case when v_multi then$f$);

revoke all on function app.dashboard_deposit_split(jsonb, uuid, date, date, text, text, uuid),
  app.report_deposits(uuid, date, date, uuid), app.snapshot_deposits(uuid, date) from public, anon, authenticated;

select app.apply_permission_gates();
