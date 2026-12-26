-- A weighed line is refunded whole, and the server checks it.
--
-- A weighed sale line (weight_g set) is one line of qty 1 priced for its whole weight. Its refund must be that whole line: the
-- same qty, the same net and SST (so the same rate x grams), the same cost, no earlier refund of it, and, when it goes back
-- to stock, exactly the line's grams in refund_return movements for that variant. The tablet already refuses anything else;
-- the server no longer trusts it to.
select app.patch_function_text('public.sync_push_refund(jsonb)'::regprocedure,
$old$  insert into refunds select * from jsonb_populate_record(null::refunds, r);$old$,
$new$  if exists (
    select 1
    from jsonb_array_elements(v_lines) e
    join sale_lines sl on sl.id = e->>'sale_line_id' and sl.sale_id = v_sale.id
    where sl.weight_g is not null
      and ((e->>'qty')::bigint <> sl.qty
           or (e->>'net_sen')::bigint <> sl.net_sen::bigint
           or (e->>'sst_sen')::bigint <> sl.sst_sen::bigint
           or (e->>'cost_sen')::bigint <> sl.unit_cost_sen::bigint * sl.qty
           or exists (select 1 from refund_lines rl where rl.sale_line_id = sl.id))
  ) then
    raise exception 'rejected: bad totals';
  end if;
  -- The grams that go back to stock are exactly the grams of the weighed lines refunded with restock, per variant.
  if exists (
    select 1
    from (
      select coalesce(w.variant_id, m.variant_id) as variant_id, coalesce(w.grams, 0) as grams, coalesce(m.qty, 0) as moved
      from (
        select sl.variant_id,
               sum(case when coalesce((e->>'restock')::boolean, false) then sl.weight_g else 0 end)::bigint as grams
        from jsonb_array_elements(v_lines) e
        join sale_lines sl on sl.id = e->>'sale_line_id' and sl.sale_id = v_sale.id and sl.weight_g is not null
        group by sl.variant_id
      ) w
      full join (
        select mm->>'variant_id' as variant_id, sum((mm->>'qty')::bigint) as qty
        from jsonb_array_elements(coalesce(p->'movements', '[]')) mm
        join variants vv on vv.shop_id = v_shop and vv.id = mm->>'variant_id' and vv.sold_by <> 'unit'
        where mm->>'type' = 'refund_return'
        group by mm->>'variant_id'
      ) m on m.variant_id = w.variant_id
    ) x
    where x.grams <> x.moved
  ) then
    raise exception 'rejected: bad totals';
  end if;
  insert into refunds select * from jsonb_populate_record(null::refunds, r);$new$);

select app.apply_permission_gates();
