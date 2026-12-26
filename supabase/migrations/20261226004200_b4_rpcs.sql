-- Bookkeeping, part 3: the financial statements, assets, year end, SST summary and accountant export.
--   bo_reports        reads (a lapsed shop may read)
--   bo_reports_write  assets and the year end
--   bo_books_export   the accountant's export: the owner, the named accountant, or the `bookkeeping` permission; audited
--
-- The statements leave year-end closing entries out: a close only moves profit from the income and cost accounts to "kept
-- profit", so the statements read the same whether a year is closed or not.

-- Every line in the books up to a day. kind: 'close' (a year-end close or its reversal), 'opening' (opening balances or their
-- reversal) or 'normal'.
create function app.b4_lines(p_shop uuid, p_to date)
returns table (account_id uuid, entry_date date, sen bigint, kind text)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select l.account_id, e.entry_date, l.debit_sen - l.credit_sen,
         case coalesce(o.source_type, e.source_type) when 'year_close' then 'close' when 'opening' then 'opening' else 'normal' end
    from journal_entries e
    join journal_lines l on l.shop_id = p_shop and l.entry_id = e.id
    left join journal_entries o on o.shop_id = p_shop and o.id = e.reverses
   where e.shop_id = p_shop and e.entry_date <= p_to
$$;

create function app.b4_fy_start(p_day date, p_month integer) returns date
language sql immutable set search_path = pg_catalog
as $$
  select make_date(extract(year from p_day)::integer - case when extract(month from p_day) < p_month then 1 else 0 end, p_month, 1)
$$;

create function app.b4_pl(p_shop uuid, p_from date, p_to date, p_cfrom date, p_cto date) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  with x as (
    select a.id, a.code, a.name, a.type, a.system_key,
           coalesce(sum(t.sen) filter (where t.entry_date between p_from and p_to), 0)::bigint as cur,
           coalesce(sum(t.sen) filter (where t.entry_date between p_cfrom and p_cto), 0)::bigint as prev
      from books_accounts a
      join app.b4_lines(p_shop, greatest(p_to, coalesce(p_cto, p_to))) t on t.account_id = a.id and t.kind <> 'close'
     where a.shop_id = p_shop and a.type in ('income', 'cost_of_sales', 'expense')
     group by a.id, a.code, a.name, a.type, a.system_key
  ), y as (
    select *, case when type = 'income' then -cur else cur end as sen, case when type = 'income' then -prev else prev end as prev_sen
      from x where cur <> 0 or prev <> 0
  )
  select jsonb_build_object('from', p_from, 'to', p_to, 'compareFrom', p_cfrom, 'compareTo', p_cto,
    'rows', coalesce(jsonb_agg(jsonb_build_object('id', id, 'code', code, 'name', name, 'type', type, 'key', system_key,
                                                   'sen', sen, 'prevSen', prev_sen) order by type, code), '[]'),
    'incomeSen', coalesce(sum(sen) filter (where type = 'income'), 0),
    'costSen', coalesce(sum(sen) filter (where type = 'cost_of_sales'), 0),
    'expenseSen', coalesce(sum(sen) filter (where type = 'expense'), 0),
    'profitSen', coalesce(sum(sen) filter (where type = 'income'), 0) - coalesce(sum(sen) filter (where type <> 'income'), 0),
    'prevIncomeSen', coalesce(sum(prev_sen) filter (where type = 'income'), 0),
    'prevCostSen', coalesce(sum(prev_sen) filter (where type = 'cost_of_sales'), 0),
    'prevExpenseSen', coalesce(sum(prev_sen) filter (where type = 'expense'), 0),
    'prevProfitSen', coalesce(sum(prev_sen) filter (where type = 'income'), 0) - coalesce(sum(prev_sen) filter (where type <> 'income'), 0))
  from y
$$;

create function app.b4_balance(p_shop uuid, p_asof date, p_month integer) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  with f as (select app.b4_fy_start(p_asof, p_month) as fy),
  t as (select a.id, a.code, a.name, a.type, a.system_key, l.sen, l.entry_date
          from app.b4_lines(p_shop, p_asof) l join books_accounts a on a.shop_id = p_shop and a.id = l.account_id
         where l.kind <> 'close'),
  bs as (select id, code, name, type, system_key,
                (case when type = 'asset' then sum(sen) else -sum(sen) end)::bigint as sen
           from t where type in ('asset', 'liability', 'equity') group by id, code, name, type, system_key),
  pl as (select (-coalesce(sum(sen) filter (where entry_date < (select fy from f)), 0))::bigint as earlier,
                (-coalesce(sum(sen) filter (where entry_date >= (select fy from f)), 0))::bigint as this
           from t where type in ('income', 'cost_of_sales', 'expense'))
  select jsonb_build_object('asOf', p_asof, 'fyStart', (select fy from f),
    'rows', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'code', code, 'name', name, 'type', type, 'key', system_key, 'sen', sen)
                                       order by type, code) from bs where sen <> 0), '[]'),
    'earlierProfitSen', (select earlier from pl), 'thisProfitSen', (select this from pl),
    'assetsSen', coalesce((select sum(sen) from bs where type = 'asset'), 0),
    'liabilitiesSen', coalesce((select sum(sen) from bs where type = 'liability'), 0),
    'equitySen', coalesce((select sum(sen) from bs where type = 'equity'), 0) + (select earlier + this from pl))
$$;

-- Indirect method. Every account except money is in exactly one group, so the groups add up to the change in money.
create function app.b4_cashflow(p_shop uuid, p_from date, p_to date) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  -- (plpgsql, not sql: the bank accounts are made by a later migration.)
  return (
  with a as (
    select x.id, x.code, x.name, x.system_key,
           case
             when x.type = 'asset' and (x.system_key in ('cash', 'petty_cash')
                  or x.system_key = 'bank' or x.system_key in (select ledger_key from bank_accounts where shop_id = p_shop)) then 'money'
             when x.type in ('income', 'cost_of_sales', 'expense') then
               case x.system_key when 'depreciation' then 'depreciation' when 'asset_disposal' then 'disposal' else 'profit' end
             when x.system_key in ('equipment', 'renovation', 'vehicles', 'accum_depreciation') then 'fixed'
             when x.type = 'equity' or x.system_key = 'loans' then 'financing'
             else 'working' end as grp
      from books_accounts x where x.shop_id = p_shop
  ),
  t as (select a.*, l.sen, l.entry_date, l.kind from app.b4_lines(p_shop, p_to) l join a on a.id = l.account_id where l.kind <> 'close'),
  flow as (select id, code, name, grp, sum(sen)::bigint as sen from t
            where kind = 'normal' and entry_date >= p_from group by id, code, name, grp),
  sums as (
    select coalesce(-sum(sen) filter (where grp in ('profit', 'depreciation', 'disposal')), 0)::bigint as profit,
           coalesce(sum(sen) filter (where grp = 'depreciation'), 0)::bigint as dep,
           coalesce(sum(sen) filter (where grp = 'disposal'), 0)::bigint as disposal,
           coalesce(-sum(sen) filter (where grp = 'fixed'), 0)::bigint as fixed,
           coalesce(-sum(sen) filter (where grp = 'working'), 0)::bigint as working,
           coalesce(-sum(sen) filter (where grp = 'financing'), 0)::bigint as financing
      from flow),
  money as (
    select coalesce(sum(sen) filter (where entry_date < p_from or kind = 'opening'), 0)::bigint as start,
           coalesce(sum(sen), 0)::bigint as finish from t where grp = 'money'),
  rows as (
    select jsonb_build_object('id', id, 'code', code, 'name', name, 'group', grp, 'sen', -sen) as j, code
      from flow where grp in ('working', 'financing', 'fixed') and sen <> 0)
  select jsonb_build_object('from', p_from, 'to', p_to,
    'profitSen', s.profit, 'depreciationSen', s.dep, 'disposalSen', s.disposal,
    'workingSen', s.working,
    'operatingSen', s.profit + s.dep + s.disposal + s.working,
    'investingSen', s.fixed - s.dep - s.disposal,
    'financingSen', s.financing,
    'changeSen', m.finish - m.start, 'openingSen', m.start, 'closingSen', m.finish,
    'rows', coalesce((select jsonb_agg(j order by code) from rows), '[]'),
    'money', coalesce((select jsonb_agg(id) from a where grp = 'money'), '[]'))
  from sums s, money m);
end
$$;

-- What the figures for the SST return come from: till sales and refunds, back-office invoices and credit notes.
create function app.b4_sst(p_shop uuid, p_from date, p_to date) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_start timestamptz := p_from::timestamp at time zone 'Asia/Kuala_Lumpur';
  v_end timestamptz := (p_to + 1)::timestamp at time zone 'Asia/Kuala_Lumpur';
  v_rows jsonb;
  v_books bigint;
begin
  with r as (
    select 'sale' as src, l.sst_rate_bp as rate, false as service, l.net_sen::bigint as value, l.sst_sen::bigint as sst
      from sales s join sale_lines l on l.shop_id = p_shop and l.sale_id = s.id
     where s.shop_id = p_shop and s.business_date between p_from and p_to
    union all
    select 'sale', null, true, s.service_charge_sen, s.service_charge_sst_sen
      from sales s where s.shop_id = p_shop and s.business_date between p_from and p_to and s.service_charge_sen <> 0
    union all
    select 'refund', sl.sst_rate_bp, false, -x.net_sen, -x.sst_sen
      from refunds f join refund_lines x on x.shop_id = p_shop and x.refund_id = f.id
      join sale_lines sl on sl.shop_id = p_shop and sl.id = x.sale_line_id
     where f.shop_id = p_shop and f.created_at >= v_start and f.created_at < v_end
    union all
    select 'refund', null, true, -f.service_charge_sen, -f.service_charge_sst_sen
      from refunds f where f.shop_id = p_shop and f.created_at >= v_start and f.created_at < v_end and f.service_charge_sen <> 0
    union all
    select 'invoice', case when l.taxed then i.sst_rate_bp else 0 end, false, l.amount_sen, l.sst_sen
      from ar_invoices i join ar_invoice_lines l on l.shop_id = p_shop and l.ar_invoice_id = i.id
     where i.shop_id = p_shop and i.status <> 'draft' and i.issue_date between p_from and p_to
    union all
    -- A credit note on an invoice with taxed and untaxed lines takes back from each in proportion to the SST it takes back.
    select 'credit_note', v.rate, false, -v.value, -v.sst from (
      select c.sst_sen, c.net_sen, i.sst_rate_bp,
             case when i.sst_sen = 0 then 0 else least(c.net_sen, round(c.sst_sen::numeric / i.sst_sen
                  * (select coalesce(sum(amount_sen), 0) from ar_invoice_lines x
                      where x.shop_id = p_shop and x.ar_invoice_id = i.id and x.taxed))::bigint) end as taxed
        from ar_credit_notes c join ar_invoices i on i.shop_id = p_shop and i.id = c.ar_invoice_id
       where c.shop_id = p_shop and c.note_date between p_from and p_to) k
      cross join lateral (values (k.sst_rate_bp, k.taxed, k.sst_sen), (0, k.net_sen - k.taxed, 0::bigint)) as v (rate, value, sst)
     where v.value <> 0 or v.sst <> 0
  ), g as (
    -- The service charge is taxed at the shop's rate; one with no SST on it is untaxed.
    select src, case when service then case when sst <> 0 then null else 0 end else rate end as rate, service,
           sum(value)::bigint as value, sum(sst)::bigint as sst
      from r group by 1, 2, 3
  )
  select coalesce(jsonb_agg(jsonb_build_object('source', src, 'rateBp', rate, 'serviceCharge', service, 'valueSen', value, 'sstSen', sst)
                            order by src, service, rate), '[]') into v_rows from g;
  select coalesce(-sum(l.debit_sen - l.credit_sen), 0)::bigint into v_books
    from journal_entries e
    join journal_lines l on l.shop_id = p_shop and l.entry_id = e.id
    join books_accounts a on a.shop_id = p_shop and a.id = l.account_id and a.system_key = 'sst'
   where e.shop_id = p_shop and e.source_type in ('sale', 'refund', 'ar_invoice', 'ar_credit_note') and e.source_date between p_from and p_to;
  return jsonb_build_object('from', p_from, 'to', p_to, 'rows', v_rows, 'booksSstSen', v_books,
    'startDate', (select start_date from books_settings where shop_id = p_shop),
    'sstNo', coalesce((select sst_no from settings where shop_id = p_shop), ''));
end
$$;

-- The financial years that have ended, and how far each is closed.
create function app.b4_years(p_shop uuid) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  st books_settings;
  v_today date := app.books_day(now());
  v_start date;
  v_end date;
  v_rows jsonb := '[]';
  v_first timestamptz;
  v_left bigint;
  v_profit bigint;
  v_late record;
begin
  select * into st from books_settings where shop_id = p_shop;
  v_start := app.b4_fy_start(st.start_date, st.fy_start_month);
  loop
    v_end := (v_start + interval '1 year' - interval '1 day')::date;
    exit when v_end >= v_today;
    select min(closed_at) into v_first from year_closes where shop_id = p_shop and fy_end = v_end and undone_at is null;
    select coalesce(-sum(l.sen) filter (where l.kind <> 'close' and l.entry_date >= v_start), 0)::bigint,
           coalesce(-sum(l.sen), 0)::bigint into v_profit, v_left
      from app.b4_lines(p_shop, v_end) l join books_accounts a on a.shop_id = p_shop and a.id = l.account_id
     where a.type in ('income', 'cost_of_sales', 'expense');
    select count(distinct e.id)::integer as n, coalesce(-sum(l.debit_sen - l.credit_sen), 0)::bigint as sen into v_late
      from journal_entries e join journal_lines l on l.shop_id = p_shop and l.entry_id = e.id
      join books_accounts a on a.shop_id = p_shop and a.id = l.account_id and a.type in ('income', 'cost_of_sales', 'expense')
     where e.shop_id = p_shop and e.late and e.source_date <= v_end and e.source_date >= v_start and e.entry_date > v_end
       and e.posted_at >= v_first and e.source_type <> 'year_close';
    v_rows := v_rows || jsonb_build_object('fyStart', v_start, 'fyEnd', v_end, 'closed', v_first is not null,
      'profitSen', v_profit, 'leftSen', v_left, 'lateCount', v_late.n, 'lateSen', v_late.sen,
      'closedAt', v_first);
    v_start := (v_end + 1);
  end loop;
  return v_rows;
end
$$;

create function app.b4_assets(p_shop uuid) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'category', a.category, 'boughtDate', a.bought_date,
      'costSen', a.cost_sen, 'residualSen', a.residual_sen, 'lifeMonths', a.life_months, 'startMonth', a.start_month,
      'paidFrom', a.paid_from, 'note', a.note, 'disposedDate', a.disposed_date, 'proceedsSen', a.proceeds_sen,
      'cancelled', a.cancelled_at is not null, 'cancelReason', a.cancel_reason,
      'writtenOffSen', coalesce(d.sen, 0),
      'monthSen', app.b4_accumulated(a.cost_sen, a.residual_sen, a.life_months, 1))
    order by (a.cancelled_at is not null), (a.disposed_date is not null), a.bought_date desc, a.name), '[]')
    from fixed_assets a
    left join lateral (
      select sum(l.debit_sen - l.credit_sen)::bigint as sen
        from journal_entries e
        join journal_lines l on l.shop_id = p_shop and l.entry_id = e.id
        join books_accounts b on b.shop_id = p_shop and b.id = l.account_id and b.system_key = 'depreciation'
        left join journal_entries o on o.shop_id = p_shop and o.id = e.reverses
       where e.shop_id = p_shop and coalesce(o.source_type, e.source_type) = 'depreciation'
         and starts_with(coalesce(o.source_id, e.source_id), a.id::text || ':')) d on true
   where a.shop_id = p_shop
$$;

create function public.bo_reports(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_json_checked boolean := app.check_json(p);
  v_shop uuid := app.active_shop_id();
  v_op text;
  st books_settings;
  v_from date;
  v_to date;
  v_cfrom date;
  v_cto date;
  v_offset integer := 0;
  v_ids uuid[];
  v_q text;
begin
  perform require_owner();
  perform app.assert_bo_permission('bookkeeping');
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  v_op := p ->> 'op';

  -- Items for an invoice line.
  if v_op = 'stock_items' then
    v_q := app.po_text(p, 'q', 60);
    return jsonb_build_object(
      'outlets', coalesce((select jsonb_agg(jsonb_build_object('id', o.id, 'name', o.name) order by o.sort_order, o.name)
                             from outlets o where o.shop_id = v_shop and o.active), '[]'),
      'items', coalesce((
        select jsonb_agg(jsonb_build_object('id', x.id, 'name', x.label, 'priceSen', x.price_sen, 'soldBy', x.sold_by,
                                            'madeToOrder', x.made_to_order) order by x.label)
          from (select v.id, i.name || case when v.name <> '' then ' ' || v.name else '' end as label, v.price_sen, v.sold_by, v.made_to_order
                  from variants v join items i on i.shop_id = v_shop and i.id = v.item_id
                 where v.shop_id = v_shop and v.active and strpos(lower(i.name || ' ' || v.name || ' ' || v.sku), lower(coalesce(v_q, ''))) > 0
                 order by 2 limit 30) x), '[]'));
  end if;
  if v_op = 'invoice_stock' then
    return jsonb_build_object('rows', coalesce((
      select jsonb_agg(jsonb_build_object('lineNo', n.line_no, 'variantId', n.variant_id, 'stockQty', n.stock_qty, 'outletId', n.outlet_id,
               'name', i.name || case when v.name <> '' then ' ' || v.name else '' end, 'soldBy', v.sold_by,
               'taken', exists (select 1 from ar_stock_moves m where m.shop_id = v_shop and m.ar_invoice_id = n.ar_invoice_id
                                  and m.line_no = n.line_no and m.kind = 'out'),
               'backQty', coalesce((select sum(m.qty) from ar_stock_moves m where m.shop_id = v_shop and m.ar_invoice_id = n.ar_invoice_id
                                      and m.line_no = n.line_no and m.kind = 'back'), 0)) order by n.line_no)
        from ar_line_items n
        join variants v on v.shop_id = v_shop and v.id = n.variant_id
        join items i on i.shop_id = v_shop and i.id = v.item_id
       where n.shop_id = v_shop and n.ar_invoice_id = app.po_uuid(p, 'id')), '[]'));
  end if;

  select * into st from books_settings where shop_id = v_shop;
  if not found then
    raise exception 'rejected: bookkeeping is not set up';
  end if;
  if v_op = 'assets' then
    return jsonb_build_object('rows', app.b4_assets(v_shop));
  end if;
  if v_op = 'years' then
    return jsonb_build_object('rows', app.b4_years(v_shop), 'isOwner', app.books_is_owner(v_shop),
                              'canClose', app.books_is_accountant(v_shop));
  end if;
  if v_op = 'balance' then
    v_to := app.books_date(p, 'as_of');
    return jsonb_build_object('now', app.b4_balance(v_shop, v_to, st.fy_start_month),
      'before', case when p ? 'compare_as_of' then app.b4_balance(v_shop, app.books_date(p, 'compare_as_of'), st.fy_start_month) end);
  end if;
  v_from := app.books_date(p, 'from');
  v_to := app.books_date(p, 'to');
  if v_to < v_from then
    raise exception 'rejected: bad date';
  end if;
  if v_op = 'pl' then
    if p ? 'compare_from' then
      v_cfrom := app.books_date(p, 'compare_from');
      v_cto := app.books_date(p, 'compare_to');
    end if;
    return app.b4_pl(v_shop, v_from, v_to, v_cfrom, v_cto);
  end if;
  if v_op = 'cashflow' then
    return app.b4_cashflow(v_shop, v_from, v_to);
  end if;
  if v_op = 'sst' then
    if v_to - v_from > 366 then
      raise exception 'rejected: at most one year at a time';
    end if;
    return app.b4_sst(v_shop, v_from, v_to);
  end if;
  if v_op = 'lines' then
    -- What is behind a figure of the statements (closing entries left out, as the statements do).
    if jsonb_typeof(p -> 'accounts') is distinct from 'array' or jsonb_array_length(p -> 'accounts') not between 1 and 200 then
      raise exception 'rejected: bad payload';
    end if;
    select array_agg(a.id) into v_ids from books_accounts a
     where a.shop_id = v_shop and a.id::text in (select jsonb_array_elements_text(p -> 'accounts'));
    if coalesce(jsonb_typeof(p -> 'offset'), 'null') <> 'null' then
      v_offset := least(app.books_amount(p, 'offset'), 10000000)::integer;
    end if;
    return jsonb_build_object(
      'totalSen', coalesce((select sum(sen) from app.b4_lines(v_shop, v_to) l
                             where l.account_id = any (v_ids) and l.entry_date >= v_from and l.kind <> 'close'), 0)::bigint,
      'rows', coalesce((
        select jsonb_agg(jsonb_build_object('entryId', x.id, 'no', x.entry_no, 'date', x.entry_date, 'memo', x.memo, 'source', x.source_type,
                 'account', x.name, 'debitSen', x.debit_sen, 'creditSen', x.credit_sen) order by x.entry_date, x.entry_no, x.line_no)
          from (select e.id, e.entry_no, e.entry_date, e.memo, e.source_type, a.name, l.debit_sen, l.credit_sen, l.line_no
                  from journal_entries e
                  join journal_lines l on l.shop_id = v_shop and l.entry_id = e.id
                  join books_accounts a on a.shop_id = v_shop and a.id = l.account_id
                  left join journal_entries o on o.shop_id = v_shop and o.id = e.reverses
                 where e.shop_id = v_shop and l.account_id = any (v_ids) and e.entry_date between v_from and v_to
                   and coalesce(o.source_type, e.source_type) <> 'year_close'
                 order by e.entry_date, e.entry_no, l.line_no limit 201 offset v_offset) x), '[]'));
  end if;
  raise exception 'rejected: bad payload';
end
$$;

create function app.b4_lock_month(p_shop uuid, p_month date, p_locked boolean, p_reason text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if app.books_month_locked(p_shop, p_month) = p_locked then
    return;
  end if;
  insert into books_period_events (shop_id, month, seq, locked, reason, by_user, by_label)
  values (p_shop, p_month, (select coalesce(max(seq), 0) + 1 from books_period_events where shop_id = p_shop and month = p_month),
          p_locked, p_reason, auth.uid(), app.user_label());
end
$$;

-- Moves the profit of a finished financial year (and anything left of earlier ones) to kept profit, and locks its months so
-- that a record arriving later is booked in the new year instead of changing the closed one.
create function app.b4_close_year(p_shop uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  st books_settings;
  v_request text := app.po_text(p, 'request_id', 80, true);
  v_end date := app.books_date(p, 'fy_end');
  v_start date;
  v_lines jsonb := '[]';
  v_total bigint := 0;
  r record;
  v_seq integer;
  v_entry uuid;
  v_month date;
  v_last date;
  v_relock boolean;
  v_locked date[] := '{}';
  v_first boolean;
begin
  select * into st from books_settings where shop_id = p_shop;
  if exists (select 1 from year_closes where shop_id = p_shop and request_id = v_request) then
    return jsonb_build_object('ok', true);
  end if;
  v_start := app.b4_fy_start(v_end, st.fy_start_month);
  if v_end <> (v_start + interval '1 year' - interval '1 day')::date
     or v_start < app.b4_fy_start(st.start_date, st.fy_start_month) then
    raise exception 'rejected: that is not a financial year of these books';
  end if;
  if v_end >= app.books_day(now()) then
    raise exception 'rejected: a year can be closed after it has ended';
  end if;
  if not st.enabled then
    raise exception 'rejected: switch bookkeeping on first';
  end if;
  perform app.books_post(p_shop, 2000);
  if exists (select 1 from app.books_sources s cross join lateral app.books_pending(p_shop, s.source_type, false, 1) c
              where c.source_date <= v_end) then
    return jsonb_build_object('catchingUp', true);
  end if;
  if exists (select 1 from books_errors where shop_id = p_shop and source_date <= v_end) then
    raise exception 'rejected: some records of that year could not be booked; see the Overview first';
  end if;
  if exists (select 1 from app.b4_lines(p_shop, v_start - 1) l join books_accounts a on a.shop_id = p_shop and a.id = l.account_id
              where a.type in ('income', 'cost_of_sales', 'expense') having coalesce(sum(l.sen), 0) <> 0) then
    raise exception 'rejected: close the earlier year first';
  end if;
  v_first := not exists (select 1 from year_closes where shop_id = p_shop and fy_end = v_end and undone_at is null);
  for r in
    select a.id, sum(l.sen)::bigint as sen from app.b4_lines(p_shop, v_end) l
      join books_accounts a on a.shop_id = p_shop and a.id = l.account_id
     where a.type in ('income', 'cost_of_sales', 'expense')
     group by a.id, a.code having sum(l.sen) <> 0 order by a.code
  loop
    v_lines := v_lines || jsonb_build_object('account', r.id, 'sen', -r.sen);
    v_total := v_total + r.sen;
  end loop;
  if not v_first and jsonb_array_length(v_lines) = 0 then
    return jsonb_build_object('ok', true);
  end if;
  v_lines := v_lines || jsonb_build_object('account', app.books_account(p_shop, 'retained'), 'sen', v_total);
  v_seq := (select coalesce(max(seq), 0) + 1 from year_closes where shop_id = p_shop and fy_end = v_end);
  -- The entry is dated the last day of the year, also when that month is already locked.
  v_last := date_trunc('month', v_end)::date;
  v_relock := app.books_month_locked(p_shop, v_last);
  perform app.b4_lock_month(p_shop, v_last, false, 'Opened for the year-end close');
  v_entry := app.books_add_entry(p_shop, v_end, 'year_close', v_end::text || '#' || v_seq,
                                 'Year-end close ' || to_char(v_end, 'DD/MM/YYYY'), v_lines);
  if v_relock then
    perform app.b4_lock_month(p_shop, v_last, true, 'Locked again after the year-end close');
  end if;
  v_month := greatest(v_start, date_trunc('month', st.start_date)::date);
  while v_month <= v_end loop
    if not app.books_month_locked(p_shop, v_month) then
      perform app.b4_lock_month(p_shop, v_month, true, 'Year-end close');
      v_locked := v_locked || v_month;
    end if;
    v_month := (v_month + interval '1 month')::date;
  end loop;
  insert into year_closes (shop_id, request_id, fy_start, fy_end, seq, entry_id, profit_sen, locked_months, created_by, closed_by_label)
  values (p_shop, v_request, v_start, v_end, v_seq, v_entry, -v_total, v_locked, auth.uid(), app.user_label());
  perform app.audit_write(p_shop, 'books.year_close', 'books_year', v_end::text, null, jsonb_build_object('profit_sen', -v_total));
  return jsonb_build_object('ok', true, 'profitSen', -v_total);
end
$$;

create function app.b4_undo_year(p_shop uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_end date := app.books_date(p, 'fy_end');
  v_reason text := app.po_text(p, 'reason', 200, true);
  c record;
  v_month date;
  v_last date;
  v_relock boolean;
  v_open date[] := '{}';
begin
  if not exists (select 1 from year_closes where shop_id = p_shop and fy_end = v_end and undone_at is null) then
    return jsonb_build_object('ok', true);
  end if;
  if exists (select 1 from year_closes where shop_id = p_shop and fy_end > v_end and undone_at is null) then
    raise exception 'rejected: undo the later year first';
  end if;
  v_last := date_trunc('month', v_end)::date;
  select coalesce(array_agg(distinct m), '{}') into v_open
    from year_closes y cross join lateral unnest(y.locked_months) m where y.shop_id = p_shop and y.fy_end = v_end and y.undone_at is null;
  v_relock := app.books_month_locked(p_shop, v_last) and not v_last = any (v_open);
  perform app.b4_lock_month(p_shop, v_last, false, 'Opened to undo the year-end close: ' || v_reason);
  for c in select * from year_closes where shop_id = p_shop and fy_end = v_end and undone_at is null order by seq desc loop
    if c.entry_id is not null then
      perform app.books_reverse(p_shop, c.entry_id, left('Year-end close undone: ' || v_reason, 300));
    end if;
    update year_closes set undone_at = now(), undone_by_label = app.user_label(), undo_reason = v_reason where shop_id = p_shop and id = c.id;
  end loop;
  if v_relock then
    perform app.b4_lock_month(p_shop, v_last, true, 'Locked again');
  end if;
  foreach v_month in array v_open loop
    perform app.b4_lock_month(p_shop, v_month, false, 'Year-end close undone: ' || left(v_reason, 200));
  end loop;
  perform app.audit_write(p_shop, 'books.year_undo', 'books_year', v_end::text, null, jsonb_build_object('reason', v_reason));
  return jsonb_build_object('ok', true);
end
$$;

create function public.bo_reports_write(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_json_checked boolean := app.check_json(p);
  v_shop uuid := app.active_shop_id();
  v_op text;
  v_today date := app.books_day(now());
  st books_settings;
  a fixed_assets;
  v_request text;
  v_id uuid;
  v_name text;
  v_category text;
  v_date date;
  v_cost bigint;
  v_residual bigint;
  v_life integer;
  v_paid text;
  v_after text;
  v_bank uuid;
  v_proceeds bigint;
  v_to text;
  v_reason text;
  v_accountant boolean;
  r record;
begin
  perform require_owner();
  perform app.assert_bo_permission('bookkeeping');
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  v_op := p ->> 'op';
  if v_op is null or v_op not in ('asset_add', 'asset_cancel', 'asset_dispose', 'asset_undispose', 'year_close', 'year_undo') then
    raise exception 'rejected: bad payload';
  end if;
  perform app.assert_shop_writable(v_shop);
  if not app.books_available(v_shop) then
    raise exception 'rejected: bookkeeping is not part of this shop''s plan';
  end if;
  v_accountant := app.books_is_accountant(v_shop);
  if v_op in ('asset_cancel', 'asset_dispose', 'asset_undispose', 'year_close') and not v_accountant then
    raise exception 'rejected: only the owner or the accountant can do this';
  end if;
  if v_op = 'year_undo' and not app.books_is_owner(v_shop) then
    raise exception 'rejected: only the shop owner can do this';
  end if;
  perform app.books_lock(v_shop);
  select * into st from books_settings where shop_id = v_shop;
  if st.shop_id is null then
    raise exception 'rejected: bookkeeping is not set up';
  end if;
  if v_op = 'year_close' then
    return app.b4_close_year(v_shop, p);
  end if;
  if v_op = 'year_undo' then
    return app.b4_undo_year(v_shop, p);
  end if;
  perform app.books_seed_accounts(v_shop);

  if v_op = 'asset_add' then
    v_request := app.po_text(p, 'request_id', 80, true);
    select id into v_id from fixed_assets where shop_id = v_shop and request_id = v_request;
    if found then
      return jsonb_build_object('id', v_id);
    end if;
    v_name := app.po_text(p, 'name', 100, true);
    v_category := p ->> 'category';
    v_paid := p ->> 'paid_from';
    if v_category is null or v_category not in ('equipment', 'renovation', 'vehicle')
       or v_paid is null or v_paid not in ('cash', 'petty', 'bank', 'own', 'already') then
      raise exception 'rejected: bad payload';
    end if;
    -- An old purchase may be from before 2000, so not books_date.
    begin
      v_date := (p ->> 'bought_date')::date;
    exception when others then
      raise exception 'rejected: bad date';
    end;
    if v_date is null or (p ->> 'bought_date') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' or v_date < date '1950-01-01' or v_date > v_today then
      raise exception 'rejected: the date it was bought cannot be in the future';
    end if;
    v_cost := app.books_amount(p, 'cost_sen');
    v_residual := app.books_amount(p, 'residual_sen');
    v_life := least(app.books_amount(p, 'life_months'), 1000)::integer;
    if v_paid = 'own' then
      perform app.books_equity_gate(v_shop);
    end if;
    if v_cost <= 0 or v_residual >= v_cost then
      raise exception 'rejected: give its cost, more than what it is worth at the end';
    end if;
    if v_life not between 1 and 600 then
      raise exception 'rejected: it lasts between 1 and 600 months';
    end if;
    v_bank := app.po_uuid(p, 'bank_account_id');
    if v_bank is not null and not exists (select 1 from bank_accounts where shop_id = v_shop and id = v_bank) then
      raise exception 'rejected: unknown bank account';
    end if;
    v_after := nullif(app.po_text(p, 'after_shift_id', 100), '');
    if v_after is not null then
      if v_paid <> 'cash' then
        raise exception 'rejected: bad payload';
      end if;
      if v_date < app.books_after(v_shop, v_after, v_cost, v_date) then
        raise exception 'rejected: the date is before that shift closed';
      end if;
    end if;
    if v_paid <> 'already' then
      if v_date < st.start_date then
        raise exception 'rejected: bought before the books started: choose "already in the books"';
      end if;
      if app.books_month_locked(v_shop, v_date) then
        raise exception 'rejected: that month is locked';
      end if;
    end if;
    insert into fixed_assets (shop_id, request_id, name, category, bought_date, cost_sen, residual_sen, life_months, start_month,
                              paid_from, bank_account_id, after_shift_id, note, created_by, created_by_label)
    values (v_shop, v_request, v_name, v_category, v_date, v_cost, v_residual, v_life,
            date_trunc('month', case when v_paid = 'already' then greatest(v_date, st.start_date) else v_date end)::date,
            v_paid, case when v_paid = 'bank' then v_bank end, v_after, coalesce(app.po_text(p, 'note', 300), ''), auth.uid(), app.user_label())
    returning id into v_id;
    if v_paid = 'cash' and v_after is null then
      perform app.books_link(v_shop, 'asset', v_id, p -> 'link');
    end if;
    perform app.audit_write(v_shop, 'books.asset_add', 'fixed_asset', v_id::text, null,
      jsonb_build_object('name', v_name, 'cost_sen', v_cost, 'life_months', v_life, 'paid_from', v_paid, 'date', v_date));
    perform app.books_post(v_shop, 1000);
    return jsonb_build_object('id', v_id);
  end if;

  select * into a from fixed_assets where shop_id = v_shop and id = app.po_uuid(p, 'id') for update;
  if not found then
    raise exception 'rejected: no such item';
  end if;

  if v_op = 'asset_cancel' then
    if a.cancelled_at is not null then
      return jsonb_build_object('id', a.id);
    end if;
    if a.disposed_date is not null then
      raise exception 'rejected: undo the sale of it first';
    end if;
    v_reason := app.po_text(p, 'reason', 200, true);
    update fixed_assets set cancelled_at = now(), cancelled_by_label = app.user_label(), cancel_reason = v_reason
     where shop_id = v_shop and id = a.id;
    perform app.books_reverse_source(v_shop, 'asset', a.id::text, 'Entered by mistake: ' || a.name);
    for r in select e.id from journal_entries e where e.shop_id = v_shop and e.source_type = 'depreciation'
                and starts_with(e.source_id, a.id::text || ':')
                and not exists (select 1 from journal_entries x where x.shop_id = v_shop and x.reverses = e.id) order by e.entry_no loop
      perform app.books_reverse(v_shop, r.id, left('Entered by mistake: ' || a.name, 300));
    end loop;
    perform app.audit_write(v_shop, 'books.asset_cancel', 'fixed_asset', a.id::text, jsonb_build_object('cost_sen', a.cost_sen),
      jsonb_build_object('reason', v_reason));
    return jsonb_build_object('id', a.id);
  end if;

  if a.cancelled_at is not null then
    raise exception 'rejected: that item was taken off';
  end if;

  if v_op = 'asset_dispose' then
    v_date := app.books_date(p, 'date');
    v_after := nullif(app.po_text(p, 'after_shift_id', 100), '');
    v_proceeds := app.books_amount(p, 'proceeds_sen');
    v_to := coalesce(p ->> 'proceeds_to', 'none');
    if v_to not in ('cash', 'petty', 'bank', 'none') or (v_proceeds > 0) <> (v_to <> 'none') then
      raise exception 'rejected: say how much was received and where it went';
    end if;
    if a.disposed_date is not null then
      if a.proceeds_sen = v_proceeds and a.disposed_date = v_date then
        return jsonb_build_object('id', a.id);
      end if;
      raise exception 'rejected: it was already sold or thrown out';
    end if;
    if v_after is not null then
      if v_to <> 'cash' then
        raise exception 'rejected: bad payload';
      end if;
      if v_date < app.books_after(v_shop, v_after, -v_proceeds, v_date) then
        raise exception 'rejected: the date is before that shift closed';
      end if;
    end if;
    if v_date < a.bought_date or v_date < st.start_date or v_date > v_today then
      raise exception 'rejected: the date must be after it was bought, inside the books, and not in the future';
    end if;
    if app.books_month_locked(v_shop, v_date) then
      raise exception 'rejected: that month is locked';
    end if;
    v_bank := app.po_uuid(p, 'bank_account_id');
    if v_bank is not null and not exists (select 1 from bank_accounts where shop_id = v_shop and id = v_bank) then
      raise exception 'rejected: unknown bank account';
    end if;
    update fixed_assets set disposed_date = v_date, proceeds_sen = v_proceeds, proceeds_to = v_to,
           proceeds_bank_id = case when v_to = 'bank' then v_bank end, proceeds_after_shift_id = v_after,
           disposed_by_label = app.user_label()
     where shop_id = v_shop and id = a.id;
    if v_to = 'cash' and v_after is null then
      perform app.books_link(v_shop, 'asset_sale', a.id, p -> 'link');
    end if;
    -- Months from the sale on were already charged if the sale is written down late: take them back.
    for r in select e.id from journal_entries e where e.shop_id = v_shop and e.source_type = 'depreciation'
                and starts_with(e.source_id, a.id::text || ':') and split_part(e.source_id, ':', 2) >= to_char(v_date, 'YYYY-MM')
                and not exists (select 1 from journal_entries x where x.shop_id = v_shop and x.reverses = e.id) order by e.entry_no loop
      perform app.books_reverse(v_shop, r.id, left('No depreciation from the month it was sold: ' || a.name, 300));
    end loop;
    perform app.audit_write(v_shop, 'books.asset_dispose', 'fixed_asset', a.id::text, null,
      jsonb_build_object('date', v_date, 'proceeds_sen', v_proceeds));
    perform app.books_post(v_shop, 1000);
    return jsonb_build_object('id', a.id);
  end if;

  -- asset_undispose
  if a.disposed_date is null then
    return jsonb_build_object('id', a.id);
  end if;
  v_reason := app.po_text(p, 'reason', 200, true);
  perform app.books_reverse_source(v_shop, 'asset_dispose', a.id::text || ':' || a.dispose_gen, left('Sale undone: ' || a.name, 300));
  update fixed_assets set disposed_date = null, proceeds_sen = null, proceeds_to = null, proceeds_bank_id = null, disposed_by_label = null,
         proceeds_after_shift_id = null,
         dispose_gen = dispose_gen + 1
   where shop_id = v_shop and id = a.id;
  delete from books_links where shop_id = v_shop and record_kind = 'asset_sale' and record_id = a.id;
  perform app.audit_write(v_shop, 'books.asset_undispose', 'fixed_asset', a.id::text,
    jsonb_build_object('date', a.disposed_date, 'proceeds_sen', a.proceeds_sen), jsonb_build_object('reason', v_reason));
  perform app.books_post(v_shop, 1000);
  return jsonb_build_object('id', a.id);
end
$$;

-- ---------------------------------------------------------------------------
-- The accountant export. Read in pieces (summary, journal pages, photos a few at a time) so a large period never has to be
-- held at once. Every call is written to the audit log. A lapsed shop may still export its books.
-- ---------------------------------------------------------------------------
create function public.bo_books_export(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_json_checked boolean := app.check_json(p);
  v_shop uuid := app.active_shop_id();
  v_op text;
  v_from date;
  v_to date;
  v_after integer := 0;
  v_ids uuid[];
  v_out jsonb;
begin
  perform require_owner();
  if not (app.books_is_accountant(v_shop) or app.has_bo_permission('bookkeeping')) then
    perform app.assert_bo_permission('bookkeeping');
  end if;
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  v_op := p ->> 'op';
  if v_op is null or v_op not in ('summary', 'journal', 'photos') then
    raise exception 'rejected: bad payload';
  end if;
  if not exists (select 1 from books_settings where shop_id = v_shop) then
    raise exception 'rejected: bookkeeping is not set up';
  end if;

  if v_op = 'photos' then
    if jsonb_typeof(p -> 'ids') is distinct from 'array' or jsonb_array_length(p -> 'ids') not between 1 and 10 then
      raise exception 'rejected: bad payload';
    end if;
    select coalesce(jsonb_agg(jsonb_build_object('id', h.id, 'mime', h.mime, 'data', d.data)), '[]') into v_out
      from ap_photos h join ap_photo_data d on d.shop_id = v_shop and d.ap_photo_id = h.id
     where h.shop_id = v_shop and h.id::text in (select jsonb_array_elements_text(p -> 'ids'))
       and to_jsonb(h) ->> 'pending' is distinct from 'true';
    perform app.audit_write(v_shop, 'books.export', 'books', 'photos', null,
      jsonb_build_object('photos', jsonb_array_length(v_out)));
    return jsonb_build_object('rows', v_out);
  end if;

  v_from := app.books_date(p, 'from');
  v_to := app.books_date(p, 'to');
  if v_to < v_from then
    raise exception 'rejected: bad date';
  end if;
  if v_op = 'journal' then
    if coalesce(jsonb_typeof(p -> 'after'), 'null') <> 'null' then
      v_after := least(app.books_amount(p, 'after'), 2000000000)::integer;
    end if;
    with e as (
      select * from journal_entries where shop_id = v_shop and entry_date between v_from and v_to and entry_no > v_after
       order by entry_no limit 500
    )
    select jsonb_build_object('next', (select max(entry_no) from e), 'more', (select count(*) from e) = 500,
      'rows', coalesce((
        select jsonb_agg(jsonb_build_array(e.entry_no, e.entry_date, e.source_date, e.source_type, e.memo, a.code, a.name,
                                           l.debit_sen, l.credit_sen, e.posted_by_label) order by e.entry_no, l.line_no)
          from e join journal_lines l on l.shop_id = v_shop and l.entry_id = e.id
          join books_accounts a on a.shop_id = v_shop and a.id = l.account_id), '[]')) into v_out;
    perform app.audit_write(v_shop, 'books.export', 'books', 'journal', null,
      jsonb_build_object('from', v_from, 'to', v_to, 'after', v_after));
    return v_out;
  end if;

  v_out := jsonb_build_object(
    'shop', (select jsonb_build_object('name', business_name, 'regNo', ssm_no, 'sstNo', sst_no) from settings where shop_id = v_shop),
    'lines', (select count(*) from journal_entries e join journal_lines l on l.shop_id = v_shop and l.entry_id = e.id
               where e.shop_id = v_shop and e.entry_date between v_from and v_to),
    'accounts', coalesce((
      select jsonb_agg(jsonb_build_object('code', a.code, 'name', a.name, 'type', a.type,
               'openingSen', coalesce(t.opening, 0), 'debitSen', coalesce(t.debit, 0), 'creditSen', coalesce(t.credit, 0),
               'closingSen', coalesce(t.opening, 0) + coalesce(t.debit, 0) - coalesce(t.credit, 0)) order by a.code)
        from books_accounts a
        left join (
          select l.account_id, sum(l.debit_sen - l.credit_sen) filter (where e.entry_date < v_from)::bigint as opening,
                 sum(l.debit_sen) filter (where e.entry_date >= v_from)::bigint as debit,
                 sum(l.credit_sen) filter (where e.entry_date >= v_from)::bigint as credit
            from journal_entries e join journal_lines l on l.shop_id = v_shop and l.entry_id = e.id
           where e.shop_id = v_shop and e.entry_date <= v_to group by 1) t on t.account_id = a.id
       where a.shop_id = v_shop), '[]'),
    'suppliers', coalesce((
      select jsonb_agg(jsonb_build_object('name', s.name, 'regNo', s.registration_no, 'tin', s.tin, 'owedSen', d.sen) order by s.name)
        from suppliers s join (select supplier_id, sum(amount_sen)::bigint as sen from app.ap_documents(v_shop, v_to) group by 1) d
          on d.supplier_id = s.id
       where s.shop_id = v_shop and d.sen <> 0), '[]'),
    'customers', coalesce((
      select jsonb_agg(jsonb_build_object('name', c.name, 'regNo', c.reg_no, 'tin', c.tin, 'owedSen', coalesce(o.owed, 0),
               'advanceSen', app.ar_advance(v_shop, c.id, v_to)) order by c.name)
        from ar_customers c
        left join (select customer_id, sum(owed_sen)::bigint as owed from app.ar_owed(v_shop, v_to) group by 1) o on o.customer_id = c.id
       where c.shop_id = v_shop and (coalesce(o.owed, 0) <> 0 or app.ar_advance(v_shop, c.id, v_to) <> 0)), '[]'),
    'photos', coalesce((
      select jsonb_agg(jsonb_build_object('id', h.id, 'date', b.bill_date, 'supplier', coalesce(s.name, b.supplier_name, ''),
               'number', coalesce(b.number, ''), 'page', h.page, 'mime', h.mime, 'size', h.size_bytes) order by b.bill_date, h.ap_bill_id, h.page)
        from ap_photos h
        left join ap_bills b on b.shop_id = v_shop and b.id = h.ap_bill_id
        left join suppliers s on s.shop_id = v_shop and s.id = b.supplier_id
       where h.shop_id = v_shop and to_jsonb(h) ->> 'pending' is distinct from 'true'
         and (b.bill_date between v_from and v_to and b.status <> 'cancelled'
              or exists (select 1 from expenses x where x.shop_id = v_shop and x.photo_id = h.id and x.cancelled_at is null
                           and x.expense_date between v_from and v_to))), '[]'));
  perform app.audit_write(v_shop, 'books.export', 'books', 'summary', null, jsonb_build_object('from', v_from, 'to', v_to));
  return v_out;
end
$$;

revoke all on function app.b4_lines(uuid, date), app.b4_fy_start(date, integer), app.b4_pl(uuid, date, date, date, date),
  app.b4_balance(uuid, date, integer), app.b4_cashflow(uuid, date, date), app.b4_sst(uuid, date, date), app.b4_years(uuid),
  app.b4_assets(uuid), app.b4_lock_month(uuid, date, boolean, text), app.b4_close_year(uuid, jsonb), app.b4_undo_year(uuid, jsonb),
  bo_reports(jsonb), bo_reports_write(jsonb), bo_books_export(jsonb)
  from public, anon, authenticated;
grant execute on function bo_reports(jsonb), bo_reports_write(jsonb), bo_books_export(jsonb) to authenticated;

select app.apply_permission_gates();
