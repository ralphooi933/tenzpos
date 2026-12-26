-- Bookkeeping, part 2: what assets and invoiced goods book, and the stock an invoice takes.
--
--   asset            Dr the asset account        Cr cash, petty cash, bank or the owner's money (nothing when already in the books)
--   depreciation     Dr depreciation             Cr depreciation so far          once a month, after the month has ended
--   asset_dispose    Dr money received, Dr depreciation so far, Dr/Cr loss or gain   Cr the asset account
--   ar_stock         Dr cost of goods sold       Cr stock (made to order: goods made); the reverse when goods come back
--
-- Straight line: after k months the total written down is round((cost - residual) * k / life), so the months add up to the
-- sen. A month is charged from the month it was bought; none is charged in the month it is sold or thrown out.

insert into app.books_sources (source_type, ord) values
  ('ar_stock', 400), ('asset', 410), ('depreciation', 420), ('asset_dispose', 430);

create function app.b4_accumulated(p_cost bigint, p_residual bigint, p_life integer, p_months integer) returns bigint
language sql immutable set search_path = pg_catalog
as $$
  select round((p_cost - p_residual)::numeric * greatest(0, least(p_months, p_life)) / p_life)::bigint
$$;

-- Whole months from one first-of-month to another.
create function app.b4_months(p_from date, p_to date) returns integer
language sql immutable set search_path = pg_catalog
as $$
  select ((extract(year from p_to) - extract(year from p_from)) * 12 + extract(month from p_to) - extract(month from p_from))::integer
$$;

create function app.b4_asset_key(p_category text) returns text
language sql immutable set search_path = pg_catalog
as $$
  select case p_category when 'equipment' then 'equipment' when 'renovation' then 'renovation' else 'vehicles' end
$$;

create function app.b4_money_account(p_shop uuid, p_pot text, p_bank uuid) returns uuid
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  return case p_pot
    when 'cash' then app.books_account(p_shop, 'cash')
    when 'petty' then app.b5_account(p_shop, 'petty_cash')
    when 'bank' then app.b5_account(p_shop, app.b5_bank_key(p_shop, p_bank))
    else app.books_account(p_shop, 'capital') end;
end
$$;

create function app.books_pending_asset(p_shop uuid, p_from date) returns table (source_id text, source_date date)
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select a.id::text, a.bought_date from fixed_assets a
   where a.shop_id = p_shop and a.paid_from <> 'already' and a.cancelled_at is null and a.bought_date >= p_from
$$;

create function app.books_post_asset(p_shop uuid, p_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  a fixed_assets;
begin
  select * into a from fixed_assets where shop_id = p_shop and id = p_id::uuid and cancelled_at is null;
  if not found then
    return;
  end if;
  perform app.books_put(p_shop, a.bought_date, 'asset', p_id, 'Bought: ' || a.name, jsonb_build_array(
    app.books_line(app.b4_asset_key(a.category), a.cost_sen),
    jsonb_build_object('account', case when a.paid_from = 'cash'
        then app.b5_account(p_shop, app.books_drawer_key(p_shop, a.bought_date, a.after_shift_id))
        else app.b4_money_account(p_shop, a.paid_from, a.bank_account_id) end, 'sen', -a.cost_sen)));
end
$$;

-- One source per asset and month: 'asset:YYYY-MM:n', n being how many entries that month already had (reversed ones, after a
-- disposal was undone).
create function app.books_pending_depreciation(p_shop uuid, p_from date) returns table (source_id text, source_date date)
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select a.id::text || ':' || to_char(m.month, 'YYYY-MM') || ':' || x.n, m.month_end
    from fixed_assets a
    cross join lateral generate_series(1, a.life_months) k
    cross join lateral (select (a.start_month + make_interval(months => k - 1))::date as month,
                               (a.start_month + make_interval(months => k) - interval '1 day')::date as month_end) m
    cross join lateral (
      select count(*) as n,
             count(*) filter (where not exists (select 1 from journal_entries r where r.shop_id = p_shop and r.reverses = e.id)) as live
        from journal_entries e
       where e.shop_id = p_shop and e.source_type = 'depreciation'
         and starts_with(e.source_id, a.id::text || ':' || to_char(m.month, 'YYYY-MM') || ':')) x
   where a.shop_id = p_shop and a.cancelled_at is null and m.month_end >= p_from
     and m.month_end < app.books_day(now())
     and (a.disposed_date is null or m.month < date_trunc('month', a.disposed_date)::date)
     and x.live = 0
$$;

create function app.books_post_depreciation(p_shop uuid, p_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  a fixed_assets;
  v_month date := (split_part(p_id, ':', 2) || '-01')::date;
  k integer;
  v_sen bigint;
begin
  select * into a from fixed_assets where shop_id = p_shop and id = split_part(p_id, ':', 1)::uuid and cancelled_at is null;
  if not found then
    return;
  end if;
  k := app.b4_months(a.start_month, v_month) + 1;
  v_sen := app.b4_accumulated(a.cost_sen, a.residual_sen, a.life_months, k)
         - app.b4_accumulated(a.cost_sen, a.residual_sen, a.life_months, k - 1);
  perform app.books_put(p_shop, (v_month + interval '1 month' - interval '1 day')::date, 'depreciation', p_id,
    'Depreciation ' || to_char(v_month, 'MM/YYYY') || ': ' || a.name,
    jsonb_build_array(app.books_line('depreciation', v_sen), app.books_line('accum_depreciation', -v_sen)));
end
$$;

create function app.books_pending_asset_dispose(p_shop uuid, p_from date) returns table (source_id text, source_date date)
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select a.id::text || ':' || a.dispose_gen, a.disposed_date from fixed_assets a
   where a.shop_id = p_shop and a.disposed_date is not null and a.cancelled_at is null and a.disposed_date >= p_from
$$;

create function app.books_post_asset_dispose(p_shop uuid, p_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  a fixed_assets;
  v_done bigint;
  v_lines jsonb;
begin
  select * into a from fixed_assets where shop_id = p_shop and id = split_part(p_id, ':', 1)::uuid and cancelled_at is null;
  if not found or a.disposed_date is null then
    return;
  end if;
  v_done := app.b4_accumulated(a.cost_sen, a.residual_sen, a.life_months,
                               app.b4_months(a.start_month, date_trunc('month', a.disposed_date)::date));
  v_lines := jsonb_build_array(
    app.books_line('accum_depreciation', v_done),
    app.books_line('asset_disposal', a.cost_sen - v_done - a.proceeds_sen),
    app.books_line(app.b4_asset_key(a.category), -a.cost_sen));
  if a.proceeds_sen > 0 then
    v_lines := v_lines || jsonb_build_object('account', case when a.proceeds_to = 'cash'
        then app.b5_account(p_shop, app.books_drawer_key(p_shop, a.disposed_date, a.proceeds_after_shift_id))
        else app.b4_money_account(p_shop, a.proceeds_to, a.proceeds_bank_id) end, 'sen', a.proceeds_sen);
  end if;
  perform app.books_put(p_shop, a.disposed_date, 'asset_dispose', p_id, 'Sold or thrown out: ' || a.name, v_lines);
end
$$;

-- ---------------------------------------------------------------------------
-- Goods on a back-office invoice. They leave stock as an ordinary stock adjustment (so tablets and stock screens see it without
-- an app update), marked 'arinv:'; the books book their cost as cost of goods sold from ar_stock_moves, not as an adjustment.
-- ---------------------------------------------------------------------------
create function app.books_pending_ar_stock(p_shop uuid, p_from date) returns table (source_id text, source_date date)
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select m.id::text, m.move_date from ar_stock_moves m where m.shop_id = p_shop and m.move_date >= p_from
$$;

create function app.books_post_ar_stock(p_shop uuid, p_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  m ar_stock_moves;
  v_sen bigint;
begin
  select * into m from ar_stock_moves where shop_id = p_shop and id = p_id::uuid;
  if not found then
    return;
  end if;
  v_sen := case m.kind when 'out' then m.cost_sen else -m.cost_sen end;
  perform app.books_put(p_shop, m.move_date, 'ar_stock', p_id,
    case m.kind when 'out' then 'Goods on invoice ' else 'Goods back from invoice ' end
      || app.ar_label('INV', coalesce((select seq from ar_invoices where shop_id = p_shop and id = m.ar_invoice_id), 0)),
    jsonb_build_array(app.books_line('cogs', v_sen), app.books_line(case when m.made then 'made' else 'inventory' end, -v_sen)));
end
$$;

select app.patch_function_text('app.books_pending_stock(uuid, date)'::regprocedure,
  $find$and not starts_with(m.id, 'purge:')$find$,
  $new$and not starts_with(m.id, 'purge:') and not starts_with(m.id, 'arinv:')$new$);

-- A year-end close is not a change the till made: "Check the books" leaves it out, as it does the opening balances.
select app.patch_function_text('app.books_check(uuid, date, date)'::regprocedure,
  $find$e.source_type not in ('sale', 'refund', 'opening')$find$,
  $new$e.source_type not in ('sale', 'refund', 'opening', 'year_close')$new$);
select app.patch_function_text('app.books_check(uuid, date, date)'::regprocedure,
  $find$o.source_type = 'opening'$find$,
  $new$o.source_type in ('opening', 'year_close')$new$);

-- What a line of an invoice draft names. p_qty_milli is the line's quantity in thousandths.
create function app.b4_line_item(p_shop uuid, p_invoice uuid, p_line integer, l jsonb, p_qty_milli bigint, p_outlet text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v variants;
  v_qty bigint;
  v_outlet uuid;
begin
  if coalesce(jsonb_typeof(l -> 'variant_id'), 'null') = 'null' then
    return;
  end if;
  select * into v from variants where shop_id = p_shop and id = l ->> 'variant_id';
  if not found then
    raise exception 'rejected: unknown item';
  end if;
  -- A weighed item is invoiced in kg (or units of 100 g) and stocked in grams.
  if v.sold_by = 'kg' then
    v_qty := p_qty_milli;
  elsif v.sold_by = '100g' then
    if p_qty_milli % 10 <> 0 then
      raise exception 'rejected: give the weight to the gram';
    end if;
    v_qty := p_qty_milli / 10;
  else
    if p_qty_milli % 1000 <> 0 then
      raise exception 'rejected: % is counted in whole pieces', v.name;
    end if;
    v_qty := p_qty_milli / 1000;
  end if;
  if v_qty < 1 or v_qty > 100000000 then
    raise exception 'rejected: bad quantity';
  end if;
  if coalesce(btrim(p_outlet), '') <> '' then
    v_outlet := app.require_outlet(p_shop, p_outlet);
  end if;
  insert into ar_line_items (shop_id, ar_invoice_id, line_no, variant_id, stock_qty, outlet_id)
  values (p_shop, p_invoice, p_line, v.id, v_qty, v_outlet);
end
$$;

create function app.b4_at(p_day date) returns timestamptz
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select case when p_day >= app.books_day(now()) then now() else (p_day::timestamp + time '12:00') at time zone 'Asia/Kuala_Lumpur' end
$$;

-- Issuing: the goods leave. Refused when the outlet does not have enough, unless the person says to go ahead.
create function app.b4_issue_stock(p_shop uuid, p_invoice uuid, p_day date, p_allow_short boolean, p_outlet text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  l record;
  v variants;
  v_outlet uuid;
  v_made boolean;
  v_have bigint;
  v_id text;
  v_cost bigint;
  v_number text := app.ar_label('INV', (select seq from ar_invoices where shop_id = p_shop and id = p_invoice));
begin
  for l in select * from ar_line_items where shop_id = p_shop and ar_invoice_id = p_invoice order by variant_id, line_no loop
    v_outlet := app.require_outlet(p_shop, coalesce(l.outlet_id::text, p_outlet));
    -- One change at a time per item, so the check and the movement agree.
    select * into v from variants where shop_id = p_shop and id = l.variant_id for update;
    v_made := coalesce(v.made_to_order, false);
    if not v_made and not p_allow_short then
      select coalesce(sum(qty), 0) into v_have from stock_movements where shop_id = p_shop and variant_id = v.id and outlet_id = v_outlet;
      if v_have < l.stock_qty then
        raise exception 'rejected: not enough stock of % (there is %)', v.name, greatest(v_have, 0);
      end if;
    end if;
    v_id := 'arinv:' || gen_random_uuid()::text;
    v_cost := abs(app.movement_cost_sen(l.stock_qty, v.cost_sen, v.sold_by));
    insert into stock_movements (id, shop_id, outlet_id, device_id, variant_id, type, qty, unit_cost_sen, created_at, request_id, staff_id, ref_id, reason)
    values (v_id, p_shop, v_outlet, 'BO', v.id, 'adjustment', -l.stock_qty, v.cost_sen, app.b4_at(p_day), v_id, 'BO', p_invoice::text,
            'Sold on invoice ' || v_number);
    insert into ar_stock_moves (shop_id, ar_invoice_id, line_no, kind, movement_id, variant_id, outlet_id, qty, cost_sen, made, move_date)
    values (p_shop, p_invoice, l.line_no, 'out', v_id, v.id, v_outlet, l.stock_qty, v_cost, v_made, p_day);
    update ar_line_items set outlet_id = v_outlet where shop_id = p_shop and id = l.id;
    if v_made then
      perform app.ingredient_consume(p_shop, v_outlet, v.id, 'when_sold', l.stock_qty, 'sale_use', 'sm:' || v_id, p_invoice::text, app.b4_at(p_day));
    end if;
  end loop;
  perform app.books_try_post(p_shop, 'ar_stock', m.id::text) from ar_stock_moves m where m.shop_id = p_shop and m.ar_invoice_id = p_invoice;
end
$$;

-- A credit note: the goods that came back go into stock again. p.returns = [{line_no, qty_milli}]; cancelling the whole
-- invoice takes everything back unless p.keep_goods is true. Goods made to order give back their ingredients only when the
-- invoice is cancelled (as a void does), not for a return (as a refund).
create function app.b4_return_stock(p_shop uuid, p_note uuid, p_invoice uuid, p jsonb, p_cancel boolean) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  o ar_stock_moves;
  v variants;
  r jsonb;
  v_left integer;
  v_qty integer;
  v_gone_cost bigint;
  v_cost bigint;
  v_id text;
  v_milli bigint;
  v_seen integer[] := '{}';
  v_line integer;
  v_day date := app.books_day(now());
  v_all boolean := p_cancel and coalesce(p -> 'keep_goods', 'false') <> 'true'::jsonb;
  v_list jsonb := coalesce(p -> 'returns', '[]');
begin
  if jsonb_typeof(v_list) <> 'array' or jsonb_array_length(v_list) > 100 then
    raise exception 'rejected: bad payload';
  end if;
  if v_all then
    select coalesce(jsonb_agg(jsonb_build_object('line_no', m.line_no) order by m.line_no), '[]') into v_list
      from ar_stock_moves m where m.shop_id = p_shop and m.ar_invoice_id = p_invoice and m.kind = 'out';
  end if;
  for r in select value from jsonb_array_elements(v_list) loop
    if jsonb_typeof(r) <> 'object' then
      raise exception 'rejected: bad payload';
    end if;
    v_line := app.ar_int(r, 'line_no', 1, 1000);
    if v_line = any (v_seen) then
      raise exception 'rejected: bad payload';
    end if;
    v_seen := v_seen || v_line;
    select * into o from ar_stock_moves where shop_id = p_shop and ar_invoice_id = p_invoice and line_no = v_line and kind = 'out';
    if not found then
      raise exception 'rejected: that line took nothing out of stock';
    end if;
    select * into v from variants where shop_id = p_shop and id = o.variant_id for update;
    select o.qty - coalesce(sum(qty), 0), coalesce(sum(cost_sen), 0) into v_left, v_gone_cost
      from ar_stock_moves where shop_id = p_shop and ar_invoice_id = p_invoice and line_no = v_line and kind = 'back';
    if v_all then
      v_qty := v_left;
      continue when v_qty = 0;
    else
      v_milli := app.ar_int(r, 'qty_milli', 1, 1000000000);
      v_qty := case v.sold_by when 'kg' then v_milli when '100g' then v_milli / 10 else v_milli / 1000 end;
      if v_qty < 1 or v_milli <> v_qty::bigint * (case v.sold_by when 'kg' then 1 when '100g' then 10 else 1000 end) then
        raise exception 'rejected: bad quantity';
      end if;
    end if;
    if v_qty > v_left then
      raise exception 'rejected: more goods cannot come back than left';
    end if;
    -- The cost it left at; the last return takes what is left, to the sen.
    v_cost := case when v_qty = v_left then o.cost_sen - v_gone_cost
                   else least(round(o.cost_sen::numeric * v_qty / o.qty)::bigint, o.cost_sen - v_gone_cost) end;
    v_id := 'arinv:' || gen_random_uuid()::text;
    insert into stock_movements (id, shop_id, outlet_id, device_id, variant_id, type, qty, unit_cost_sen, created_at, request_id, staff_id, ref_id, reason)
    values (v_id, p_shop, o.outlet_id, 'BO', o.variant_id, 'adjustment', v_qty, v.cost_sen, now(), v_id, 'BO', p_invoice::text,
            'Returned on a credit note');
    insert into ar_stock_moves (shop_id, ar_invoice_id, line_no, kind, ar_credit_note_id, movement_id, variant_id, outlet_id, qty, cost_sen, made, move_date)
    values (p_shop, p_invoice, v_line, 'back', p_note, v_id, o.variant_id, o.outlet_id, v_qty, v_cost, o.made, v_day);
    if o.made and p_cancel then
      perform app.ingredient_consume(p_shop, o.outlet_id, o.variant_id, 'when_sold', -v_qty::bigint, 'void_return', 'sm:' || v_id, p_invoice::text, now());
    end if;
  end loop;
  perform app.books_try_post(p_shop, 'ar_stock', m.id::text) from ar_stock_moves m where m.shop_id = p_shop and m.ar_credit_note_id = p_note;
end
$$;

select app.patch_function_text('app.ar_save_invoice(uuid, jsonb)'::regprocedure,
  $find$    values (p_shop, v_id, v_no, app.ar_text(l, 'description', 200, true), v_qty, v_price, v_amount, v_taxed, v_sst);$find$,
  $new$    values (p_shop, v_id, v_no, app.ar_text(l, 'description', 200, true), v_qty, v_price, v_amount, v_taxed, v_sst);
    perform app.b4_line_item(p_shop, v_id, v_no, l, v_qty, p ->> 'outlet_id');$new$);
select app.patch_function_text('app.ar_issue(uuid, jsonb)'::regprocedure,
  $find$  perform app.books_try_post(p_shop, 'ar_invoice', v_id::text);$find$,
  $new$  perform app.books_try_post(p_shop, 'ar_invoice', v_id::text);
  perform app.b4_issue_stock(p_shop, v_id, v_day, coalesce(p -> 'allow_short' = 'true'::jsonb, false), p ->> 'outlet_id');$new$);
select app.patch_function_text('app.ar_credit(uuid, jsonb, boolean)'::regprocedure,
  $find$  perform app.books_try_post(p_shop, 'ar_credit_note', n.id::text);$find$,
  $new$  perform app.books_try_post(p_shop, 'ar_credit_note', n.id::text);
  perform app.b4_return_stock(p_shop, n.id, i.id, p, p_cancel);$new$);

revoke all on function
  app.b4_accumulated(bigint, bigint, integer, integer), app.b4_months(date, date), app.b4_asset_key(text), app.b4_money_account(uuid, text, uuid),
  app.books_pending_asset(uuid, date), app.books_post_asset(uuid, text), app.books_pending_depreciation(uuid, date),
  app.books_post_depreciation(uuid, text), app.books_pending_asset_dispose(uuid, date), app.books_post_asset_dispose(uuid, text),
  app.books_pending_ar_stock(uuid, date), app.books_post_ar_stock(uuid, text), app.b4_line_item(uuid, uuid, integer, jsonb, bigint, text),
  app.b4_at(date), app.b4_issue_stock(uuid, uuid, date, boolean, text), app.b4_return_stock(uuid, uuid, uuid, jsonb, boolean)
  from public, anon, authenticated;

select app.apply_permission_gates();
