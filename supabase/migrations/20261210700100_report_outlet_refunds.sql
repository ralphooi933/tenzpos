-- The daily report's per-outlet split: a switched-off outlet whose only activity that day was a refund (for instance of an
-- earlier day's sale) still has that refund in the totals, so an outlet with a refund that day counts, both for "more than one
-- outlet" and for the split.
select app.patch_function_text('public.report_snapshot(uuid,date,timestamptz)'::regprocedure,
$f$s.business_date = p_date))) > 1;$f$,
$f$s.business_date = p_date)
                      or exists (select 1 from refunds f where f.shop_id = p_shop and f.outlet_id = o.id and f.created_at >= v_start and f.created_at < v_end))) > 1;$f$);
select app.patch_function_text('public.report_snapshot(uuid,date,timestamptz)'::regprocedure,
$f$s.business_date = p_date));$f$,
$f$s.business_date = p_date)
              or exists (select 1 from refunds f where f.shop_id = p_shop and f.outlet_id = o.id and f.created_at >= v_start and f.created_at < v_end));$f$);

select app.apply_permission_gates();
