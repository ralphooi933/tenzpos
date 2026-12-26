-- Bookkeeping, part 5: the two calls of the back office. bo_books only reads (a lapsed shop may still read and
-- export), bo_books_write changes things. Both need the `bookkeeping` permission.

create function app.books_is_owner(p_shop uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select exists (select 1 from shop_members where shop_id = p_shop and user_id = auth.uid() and role = 'owner')
$$;

-- The owner, or the team member the owner named as the accountant.
create function app.books_is_accountant(p_shop uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select app.books_is_owner(p_shop) or exists (select 1 from books_settings where shop_id = p_shop and accountant = auth.uid())
$$;

-- Writing to an opening or equity account (the owner's money, drawings, opening balances, anything that belongs to the days
-- before the books started) needs the same right as the opening balances screen. Without the add-on nothing is booked.
create function app.books_equity_gate(p_shop uuid) returns void
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if app.books_available(p_shop) and not app.books_is_accountant(p_shop) then
    raise exception 'rejected: only the owner or the accountant can record this: it changes the owner''s money or the opening balances';
  end if;
end
$$;

create function app.books_before_start(p_shop uuid, p_day date) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select exists (select 1 from books_settings where shop_id = p_shop and start_date > p_day)
$$;

create function app.books_date(p jsonb, p_key text) returns date
language plpgsql immutable set search_path = pg_catalog
as $$
declare
  v text := p ->> p_key;
  d date;
begin
  if jsonb_typeof(p -> p_key) is distinct from 'string' or v !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
    raise exception 'rejected: bad date';
  end if;
  begin
    d := v::date;
  exception when others then
    raise exception 'rejected: bad date';
  end;
  if d < date '2000-01-01' or d > date '2100-01-01' then
    raise exception 'rejected: bad date';
  end if;
  return d;
end
$$;

-- Whole sen, 0 to RM 10 billion; a missing key is 0.
-- The one limit for any amount of money in the books: RM1,000,000,000 (in sen). Every part of the module asks here.
create function app.books_max_sen() returns bigint
language sql immutable set search_path = pg_catalog
as $$ select 100000000000::bigint $$;

create function app.books_amount(p jsonb, p_key text) returns bigint
language plpgsql immutable set search_path = pg_catalog, public, pg_temp
as $$
begin
  if coalesce(jsonb_typeof(p -> p_key), 'null') = 'null' then
    return 0;
  end if;
  if not is_int(p -> p_key) or (p ->> p_key)::numeric < 0 then
    raise exception 'rejected: bad amount';
  end if;
  if (p ->> p_key)::numeric > app.books_max_sen() then
    raise exception 'rejected: an amount can be at most RM1,000,000,000';
  end if;
  return (p ->> p_key)::bigint;
end
$$;

-- Debits less credits of one system account, for everything that happened up to a day.
create function app.books_balance(p_shop uuid, p_keys text[], p_to date) returns bigint
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(sum(l.debit_sen - l.credit_sen), 0)::bigint
    from books_accounts a
    join journal_lines l on l.shop_id = p_shop and l.account_id = a.id
    join journal_entries e on e.shop_id = p_shop and e.id = l.entry_id
   where a.shop_id = p_shop and a.system_key = any (p_keys) and (p_to is null or e.source_date <= p_to)
$$;

-- What the stock on hand at the end of a day is worth at today's cost prices, worked out from the POS records alone.
create function app.books_pos_stock(p_shop uuid, p_to date) returns bigint
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce((
      select sum(app.movement_cost_sen(greatest(q.qty, 0), v.cost_sen, v.sold_by))
        from (select outlet_id, variant_id, sum(qty)::bigint as qty from stock_movements
               where shop_id = p_shop and created_at < ((p_to + 1)::timestamp at time zone 'Asia/Kuala_Lumpur')
               group by 1, 2) q
        join variants v on v.shop_id = p_shop and v.id = q.variant_id), 0)::bigint
    + coalesce((
      select sum(round(greatest(q.qty, 0)::numeric * i.cost_per_purchase_unit_sen / i.purchase_unit_size))
        from (select outlet_id, ingredient_id, sum(qty)::bigint as qty from ingredient_movements
               where shop_id = p_shop and created_at < ((p_to + 1)::timestamp at time zone 'Asia/Kuala_Lumpur')
               group by 1, 2) q
        join ingredients i on i.shop_id = p_shop and i.id = q.ingredient_id), 0)::bigint
$$;

create function app.books_check(p_shop uuid, p_from date, p_to date) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  st books_settings;
  v_from date;
  v_start timestamptz;
  v_end timestamptz;
  pos record;
  v_rows jsonb := '[]';
  r record;
  v_books bigint;
  v_other bigint;
  v_missing bigint := 0;
begin
  select * into st from books_settings where shop_id = p_shop;
  v_from := greatest(p_from, st.start_date);
  if p_to < v_from then
    raise exception 'rejected: the books start on %', st.start_date;
  end if;
  if p_to - v_from > 366 then
    raise exception 'rejected: check at most one year at a time';
  end if;
  v_start := v_from::timestamp at time zone 'Asia/Kuala_Lumpur';
  v_end := (p_to + 1)::timestamp at time zone 'Asia/Kuala_Lumpur';
  select coalesce(sum((d ->> 'revenueSen')::bigint), 0)::bigint as revenue, coalesce(sum((d ->> 'sstSen')::bigint), 0)::bigint as sst,
         coalesce(sum((d ->> 'serviceChargeSen')::bigint), 0)::bigint as charge,
         coalesce(sum((d ->> 'roundingSen')::bigint), 0)::bigint as rounding, coalesce(sum((d ->> 'costSen')::bigint), 0)::bigint as cost
    into pos from jsonb_array_elements(sales_summary_core(p_shop, v_from, p_to)) d;

  -- Figures of the period: what the POS reports say against what sales and refunds put in the books. Whatever else touched
  -- the same accounts (journals, later parts) is shown beside it, not mixed in.
  for r in
    with pay as (
      select app.books_method_key(p_shop, x.method) as key, sum(x.sen)::bigint as sen from (
        select payment_method as method, (total_sen - deposit_sen)::bigint as sen from sales
         where shop_id = p_shop and business_date between v_from and p_to
        union all
        select method, -total_sen::bigint from refunds where shop_id = p_shop and created_at >= v_start and created_at < v_end) x
      group by 1
    )
    select v.ord, v.key, v.label, v.keys, v.sign, v.pos from (values
      (1, 'sales', 'Sales after discounts and refunds, without SST', array['sales', 'discounts', 'refunds'], -1, pos.revenue),
      (2, 'sst', 'SST charged', array['sst'], -1, pos.sst),
      (3, 'service_charge', 'Service charge', array['service_charge'], -1, pos.charge),
      (4, 'rounding', '5 sen rounding', array['rounding'], -1, pos.rounding),
      (5, 'cost', 'Cost of goods sold', array['cogs'], 1, pos.cost)) as v (ord, key, label, keys, sign, pos)
    union all
    select 10 + k.ord, 'pay_' || k.key, k.label,
           -- Cash taken or given back at the back office is booked against the drawer money not explained yet.
           case when k.key = 'cash' then array['cash', 'drawer_open'] else array[k.key] end, 1, coalesce(pay.sen, 0)
      from (values (1, 'cash', 'Money received: cash'), (2, 'card_clearing', 'Money received: card'),
                   (3, 'ewallet_clearing', 'Money received: e-wallet and DuitNow'), (4, 'bank', 'Money received: bank transfer'),
                   (5, 'other_clearing', 'Money received: other'), (6, 'store_credit', 'Paid with store credit')) as k (ord, key, label)
      left join pay on pay.key = k.key
     where coalesce(pay.sen, 0) <> 0 or exists (
       select 1 from journal_lines l join books_accounts a on a.shop_id = p_shop and a.id = l.account_id and a.system_key = k.key
         join journal_entries e on e.shop_id = p_shop and e.id = l.entry_id
        where l.shop_id = p_shop and e.source_date between v_from and p_to and e.source_type in ('sale', 'refund'))
    order by 1
  loop
    select coalesce(sum(l.debit_sen - l.credit_sen) filter (where e.source_type in ('sale', 'refund')), 0)::bigint * r.sign,
           coalesce(sum(l.debit_sen - l.credit_sen) filter (where e.source_type not in ('sale', 'refund', 'opening')
             and not exists (select 1 from journal_entries o where o.shop_id = p_shop and o.id = e.reverses and o.source_type = 'opening')),
             0)::bigint * r.sign
      into v_books, v_other
      from books_accounts a
      join journal_lines l on l.shop_id = p_shop and l.account_id = a.id
      join journal_entries e on e.shop_id = p_shop and e.id = l.entry_id
     where a.shop_id = p_shop and a.system_key = any (r.keys) and e.source_date between v_from and p_to;
    v_rows := v_rows || jsonb_build_object('key', r.key, 'label', r.label, 'posSen', r.pos, 'booksSen', v_books,
                                           'diffSen', v_books - r.pos, 'otherSen', v_other, 'at', 'period');
  end loop;

  -- Balances at the end of the period.
  for r in
    select * from (values
      (1, 'stock', 'Stock value', array['inventory', 'ingredients'], 1, app.books_pos_stock(p_shop, p_to)),
      (2, 'store_credit', 'Store credit customers hold', array['store_credit'], -1,
        (select coalesce(sum(amount_sen), 0)::bigint from credit_ledger where shop_id = p_shop and created_at < v_end)),
      (3, 'deposits', 'Booking deposits you hold', array['deposits'], -1,
        (select coalesce(sum(case when kind = 'taken' then sen when conflict then 0 else -sen end), 0)::bigint
           from deposit_events where shop_id = p_shop and created_at < v_end))) as v (ord, key, label, keys, sign, pos)
    order by 1
  loop
    v_books := app.books_balance(p_shop, r.keys, p_to) * r.sign;
    v_rows := v_rows || jsonb_build_object('key', r.key, 'label', r.label, 'posSen', r.pos, 'booksSen', v_books,
                                           'diffSen', v_books - r.pos, 'otherSen', 0, 'at', 'end');
  end loop;

  select coalesce(sum((select count(*) from app.books_pending(p_shop, s.source_type, false, 1000) c where c.source_date <= p_to
                          and c.source_date >= v_from)), 0)
    into v_missing from app.books_sources s;
  return jsonb_build_object('from', v_from, 'to', p_to, 'rows', v_rows, 'waiting', v_missing,
    'failed', (select count(*) from books_errors where shop_id = p_shop and source_date between v_from and p_to),
    'clearedBefore', st.cleared_before);
end
$$;

-- Balances at the start of the first day, as far as the POS knows them.
create function app.books_opening_suggest(p_shop uuid, p_start date) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select jsonb_build_object(
    'inventory', coalesce((
      select sum(app.movement_cost_sen(greatest(q.qty, 0), v.cost_sen, v.sold_by))
        from (select outlet_id, variant_id, sum(qty)::bigint as qty from stock_movements
               where shop_id = p_shop and created_at < (p_start::timestamp at time zone 'Asia/Kuala_Lumpur') group by 1, 2) q
        join variants v on v.shop_id = p_shop and v.id = q.variant_id), 0),
    'ingredients', coalesce((
      select sum(round(greatest(q.qty, 0)::numeric * i.cost_per_purchase_unit_sen / i.purchase_unit_size))
        from (select outlet_id, ingredient_id, sum(qty)::bigint as qty from ingredient_movements
               where shop_id = p_shop and created_at < (p_start::timestamp at time zone 'Asia/Kuala_Lumpur') group by 1, 2) q
        join ingredients i on i.shop_id = p_shop and i.id = q.ingredient_id), 0),
    'store_credit', greatest(0, coalesce((select sum(amount_sen) from credit_ledger
        where shop_id = p_shop and created_at < (p_start::timestamp at time zone 'Asia/Kuala_Lumpur')), 0)),
    'deposits', greatest(0, coalesce((select sum(case when kind = 'taken' then sen when conflict then 0 else -sen end)
        from deposit_events where shop_id = p_shop and created_at < (p_start::timestamp at time zone 'Asia/Kuala_Lumpur')), 0)),
    -- From the till's records, which the drawer part fills in.
    'cash', 0)
$$;

-- The opening entry in force (not reversed), if any.
create function app.books_opening_entry(p_shop uuid) returns uuid
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select e.id from journal_entries e
   where e.shop_id = p_shop and e.source_type = 'opening'
     and not exists (select 1 from journal_entries x where x.shop_id = p_shop and x.reverses = e.id)
   order by e.entry_no desc limit 1
$$;

create function app.books_entry_json(p_shop uuid, e journal_entries) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select jsonb_build_object('id', e.id, 'no', e.entry_no, 'date', e.entry_date, 'happened', e.source_date, 'late', e.late,
    'source', e.source_type, 'memo', e.memo, 'by', e.posted_by_label, 'reverses', e.reverses,
    'reversed', exists (select 1 from journal_entries x where x.shop_id = p_shop and x.reverses = e.id),
    'lines', (select jsonb_agg(jsonb_build_object('account', l.account_id, 'code', a.code, 'name', a.name,
                                                  'debitSen', l.debit_sen, 'creditSen', l.credit_sen) order by l.line_no)
                from journal_lines l join books_accounts a on a.shop_id = p_shop and a.id = l.account_id
               where l.shop_id = p_shop and l.entry_id = e.id))
$$;

create function app.books_status(p_shop uuid) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  st books_settings;
  v_today date := app.books_day(now());
  v jsonb;
  v_fy date;
begin
  select * into st from books_settings where shop_id = p_shop;
  v := jsonb_build_object('available', app.books_available(p_shop), 'setUp', st.shop_id is not null,
         'enabled', coalesce(st.enabled, false), 'today', v_today, 'isOwner', app.books_is_owner(p_shop),
         'canJournal', app.books_is_accountant(p_shop));
  if st.shop_id is null then
    return v;
  end if;
  -- The first day of the financial year we are in.
  v_fy := make_date(extract(year from v_today)::integer - case when extract(month from v_today) < st.fy_start_month then 1 else 0 end,
                    st.fy_start_month, 1);
  v := v || jsonb_build_object('startDate', st.start_date, 'fyStartMonth', st.fy_start_month, 'fyStart', v_fy,
    'clearedBefore', st.cleared_before, 'accountant', st.accountant, 'lastPostedAt', st.last_posted_at,
    'waiting', case when st.enabled then app.books_pending_count(p_shop, 1000) else 0 end,
    'errorCount', (select count(*) from books_errors where shop_id = p_shop),
    'errors', coalesce((select jsonb_agg(jsonb_build_object('source', x.source_type, 'date', x.source_date, 'message', x.message,
                                                             'attempts', x.attempts) order by x.source_date)
                          from (select * from books_errors where shop_id = p_shop order by source_date limit 20) x), '[]'),
    'openingDone', app.books_opening_entry(p_shop) is not null,
    'locked', coalesce((select jsonb_agg(m.month order by m.month) from (
                          select distinct on (month) month, locked from books_period_events where shop_id = p_shop
                           order by month, seq desc) m where m.locked), '[]'),
    'money', jsonb_build_object(
      'cashSen', app.books_balance(p_shop, array['cash'], null),
      'bankSen', app.books_balance(p_shop, array['bank'], null),
      'notBankedSen', app.books_balance(p_shop, array['card_clearing', 'ewallet_clearing', 'other_clearing'], null),
      'owedToYouSen', app.books_balance(p_shop, array['receivables'], null),
      'youOweSen', -app.books_balance(p_shop, array['payables', 'grni'], null),
      'sstSen', -app.books_balance(p_shop, array['sst'], null),
      'customerMoneySen', -app.books_balance(p_shop, array['store_credit', 'deposits', 'gift_cards'], null),
      'stockSen', app.books_balance(p_shop, array['inventory', 'ingredients'], null),
      'toCheckSen', app.books_balance(p_shop, array['suspense'], null),
      -- Positive: money gone from the drawer that nobody has explained yet.
      'unexplainedSen', app.books_balance(p_shop, array['drawer_open'], null)));
  if app.books_is_owner(p_shop) then
    v := v || jsonb_build_object('team', coalesce((select jsonb_agg(jsonb_build_object('id', m.user_id, 'email', u.email) order by u.email)
                 from shop_members m join auth.users u on u.id = m.user_id where m.shop_id = p_shop and m.role <> 'owner'), '[]'));
  end if;
  return v;
end
$$;

create function public.bo_books(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_json_checked boolean := app.check_json(p);
  v_shop uuid := app.active_shop_id();
  v_op text;
  v_from date;
  v_to date;
  v_offset integer := 0;
  v_account books_accounts;
  v_open bigint;
  st books_settings;
begin
  perform require_owner();
  perform app.assert_bo_permission('bookkeeping');
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  v_op := p ->> 'op';
  if v_op = 'status' then
    return app.books_status(v_shop);
  end if;
  select * into st from books_settings where shop_id = v_shop;
  if not found then
    raise exception 'rejected: bookkeeping is not set up';
  end if;
  if v_op = 'opening' then
    -- firstShift: what the drawer held (floatSen) differs from the opening cash by sen; atStart: a shift ran over the start.
    return jsonb_build_object('suggest', app.books_opening_suggest(v_shop, st.start_date),
      'firstShift', (select jsonb_build_object('floatSen', g.float_sen, 'sen', g.sen, 'atStart', g.shift_id = 'start')
                       from app.books_shift_gaps(v_shop) g
                      where g.is_first and g.other = 'opening_difference' and g.sen <> 0),
      'current', (select jsonb_object_agg(a.system_key, abs(l.debit_sen - l.credit_sen))
                    from journal_lines l join books_accounts a on a.shop_id = v_shop and a.id = l.account_id
                   where l.shop_id = v_shop and l.entry_id = app.books_opening_entry(v_shop)));
  end if;
  v_from := app.books_date(p, 'from');
  v_to := app.books_date(p, 'to');
  if v_to < v_from then
    raise exception 'rejected: bad date';
  end if;
  if coalesce(jsonb_typeof(p -> 'offset'), 'null') <> 'null' then
    v_offset := least(app.books_amount(p, 'offset'), 10000000)::integer;
  end if;
  if v_op = 'check' then
    return app.books_check(v_shop, v_from, v_to);
  end if;
  if v_op = 'trial' then
    return jsonb_build_object('rows', coalesce((
      select jsonb_agg(jsonb_build_object('id', a.id, 'code', a.code, 'name', a.name, 'type', a.type, 'systemKey', a.system_key,
               'hidden', a.hidden, 'openingSen', coalesce(t.opening, 0), 'debitSen', coalesce(t.debit, 0),
               'creditSen', coalesce(t.credit, 0), 'closingSen', coalesce(t.opening, 0) + coalesce(t.debit, 0) - coalesce(t.credit, 0))
             order by a.code)
        from books_accounts a
        left join (
          select l.account_id,
                 sum(l.debit_sen - l.credit_sen) filter (where e.entry_date < v_from)::bigint as opening,
                 sum(l.debit_sen) filter (where e.entry_date >= v_from)::bigint as debit,
                 sum(l.credit_sen) filter (where e.entry_date >= v_from)::bigint as credit
            from journal_entries e join journal_lines l on l.shop_id = v_shop and l.entry_id = e.id
           where e.shop_id = v_shop and e.entry_date <= v_to
           group by 1) t on t.account_id = a.id
       where a.shop_id = v_shop), '[]'));
  end if;
  if v_op = 'account' then
    select * into v_account from books_accounts where shop_id = v_shop and id = app.po_uuid(p, 'account');
    if not found then
      raise exception 'rejected: no such account';
    end if;
    select coalesce(sum(l.debit_sen - l.credit_sen), 0)::bigint into v_open
      from journal_lines l join journal_entries e on e.shop_id = v_shop and e.id = l.entry_id
     where l.shop_id = v_shop and l.account_id = v_account.id and e.entry_date < v_from;
    return jsonb_build_object('id', v_account.id, 'code', v_account.code, 'name', v_account.name, 'type', v_account.type,
      'openingSen', v_open,
      'rows', coalesce((
        select jsonb_agg(jsonb_build_object('entryId', x.id, 'no', x.entry_no, 'date', x.entry_date, 'late', x.late,
                 'happened', x.source_date, 'source', x.source_type, 'memo', x.memo, 'debitSen', x.debit_sen,
                 'creditSen', x.credit_sen, 'balanceSen', v_open + x.run) order by x.entry_date, x.entry_no)
          from (
            select e.id, e.entry_no, e.entry_date, e.late, e.source_date, e.source_type, e.memo, l.debit_sen, l.credit_sen,
                   sum(l.debit_sen - l.credit_sen) over (order by e.entry_date, e.entry_no)::bigint as run
              from journal_lines l join journal_entries e on e.shop_id = v_shop and e.id = l.entry_id
             where l.shop_id = v_shop and l.account_id = v_account.id and e.entry_date between v_from and v_to
             order by e.entry_date, e.entry_no limit 201 offset v_offset) x), '[]'));
  end if;
  if v_op = 'entries' then
    return jsonb_build_object('rows', coalesce((
      select jsonb_agg(app.books_entry_json(v_shop, e) order by e.entry_no desc)
        from (select * from journal_entries where shop_id = v_shop and entry_date between v_from and v_to
                 and (p ->> 'source' is null or source_type = p ->> 'source')
               order by entry_no desc limit 101 offset v_offset) e), '[]'));
  end if;
  raise exception 'rejected: bad payload';
end
$$;

create function public.bo_books_write(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_json_checked boolean := app.check_json(p);
  v_shop uuid := app.active_shop_id();
  v_op text;
  v_today date := app.books_day(now());
  st books_settings;
  v_start date;
  v_fy integer;
  v_owner boolean;
  v_accountant boolean;
  v_month date;
  v_reason text;
  v_name text;
  v_type text;
  v_code text;
  v_account books_accounts;
  v_entry journal_entries;
  v_id uuid;
  v_lines jsonb := '[]';
  v_amounts jsonb;
  v_sen bigint;
  v_debit bigint;
  v_credit bigint;
  v_total bigint := 0;
  v_req text;
  v_uid uuid;
  l jsonb;
  r record;
begin
  perform require_owner();
  perform app.assert_bo_permission('bookkeeping');
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  v_op := p ->> 'op';
  if v_op is null or v_op not in ('enable', 'disable', 'refresh', 'fy', 'accountant', 'account_add', 'account_rename', 'account_hide',
                                  'opening', 'manual', 'reverse', 'lock', 'unlock') then
    raise exception 'rejected: bad payload';
  end if;
  perform app.assert_shop_writable(v_shop);
  if v_op <> 'disable' and not app.books_available(v_shop) then
    raise exception 'rejected: bookkeeping is not part of this shop''s plan';
  end if;
  v_owner := app.books_is_owner(v_shop);
  v_accountant := app.books_is_accountant(v_shop);
  if v_op in ('enable', 'disable', 'accountant') and not v_owner then
    raise exception 'rejected: only the shop owner can do this';
  end if;
  if v_op in ('fy', 'opening', 'manual', 'reverse', 'unlock') and not v_accountant then
    raise exception 'rejected: only the owner or the accountant can do this';
  end if;
  perform app.books_lock(v_shop);
  select * into st from books_settings where shop_id = v_shop;
  if st.shop_id is null and v_op <> 'enable' then
    raise exception 'rejected: bookkeeping is not set up';
  end if;

  if v_op = 'enable' then
    v_start := case when p ? 'start_date' then app.books_date(p, 'start_date') else coalesce(st.start_date, v_today) end;
    v_fy := case when p ? 'fy_start_month' then app.books_amount(p, 'fy_start_month')::integer else coalesce(st.fy_start_month, 1) end;
    if v_fy not between 1 and 12 then
      raise exception 'rejected: bad month';
    end if;
    if v_start > v_today + 31 then
      raise exception 'rejected: the start date is too far ahead';
    end if;
    if st.shop_id is null then
      perform app.books_start_check(v_shop, null, v_start);
      insert into books_settings (shop_id, start_date, fy_start_month) values (v_shop, v_start, v_fy);
    else
      if v_start > st.start_date and exists (select 1 from journal_entries where shop_id = v_shop) then
        raise exception 'rejected: the books already have entries, so the start date can only move earlier';
      end if;
      if v_start <> st.start_date and v_start < st.cleared_before then
        raise exception 'rejected: history clean-up deleted the records before %, so the earliest day the books can start is %',
          to_char(st.cleared_before, 'DD/MM/YYYY'),
          to_char(case when v_start < st.start_date then least(st.start_date, st.cleared_before) else st.cleared_before end, 'DD/MM/YYYY');
      end if;
      if v_start <> st.start_date then
        -- Refused before anything changes: locked months, closed years, and what cannot be booked again.
        perform app.books_start_check(v_shop, st.start_date, v_start);
      end if;
      if v_start <> st.start_date and app.books_opening_entry(v_shop) is not null then
        -- The opening balances were for the old day.
        perform app.books_reverse(v_shop, app.books_opening_entry(v_shop), 'Opening balances taken back: the start date changed');
      end if;
      update books_settings set enabled = true, start_date = v_start, fy_start_month = v_fy, updated_at = now() where shop_id = v_shop;
    end if;
    perform app.books_seed_accounts(v_shop);
    if st.shop_id is not null and v_start <> st.start_date then
      perform app.books_start_moved(v_shop, st.start_date, v_start);
    end if;
    perform app.audit_write(v_shop, 'books.enable', 'books', 'books', to_jsonb(st), jsonb_build_object('start_date', v_start, 'fy_start_month', v_fy));
    return app.books_status(v_shop);
  end if;

  if v_op = 'disable' then
    update books_settings set enabled = false, updated_at = now() where shop_id = v_shop;
    perform app.audit_write(v_shop, 'books.disable', 'books', 'books', null, null);
    return app.books_status(v_shop);
  end if;

  if v_op = 'refresh' then
    return app.books_post(v_shop, 300);
  end if;

  if v_op = 'fy' then
    v_fy := app.books_amount(p, 'fy_start_month')::integer;
    if v_fy not between 1 and 12 then
      raise exception 'rejected: bad month';
    end if;
    update books_settings set fy_start_month = v_fy, updated_at = now() where shop_id = v_shop;
    perform app.audit_write(v_shop, 'books.financial_year', 'books', 'books', jsonb_build_object('month', st.fy_start_month),
                            jsonb_build_object('month', v_fy));
    return app.books_status(v_shop);
  end if;

  if v_op = 'accountant' then
    v_uid := app.po_uuid(p, 'user_id');
    if v_uid is not null and not exists (select 1 from shop_members where shop_id = v_shop and user_id = v_uid) then
      raise exception 'rejected: that person is not in the team';
    end if;
    update books_settings set accountant = v_uid, updated_at = now() where shop_id = v_shop;
    perform app.audit_write(v_shop, 'books.accountant', 'books', 'books', jsonb_build_object('user', st.accountant), jsonb_build_object('user', v_uid));
    return app.books_status(v_shop);
  end if;

  if v_op in ('account_add', 'account_rename', 'account_hide') then
    if v_op <> 'account_hide' then
      v_name := btrim(coalesce(p ->> 'name', ''));
      if v_name = '' or char_length(v_name) > 80 then
        raise exception 'rejected: give the account a name of up to 80 letters';
      end if;
    end if;
    if v_op = 'account_add' then
      v_type := p ->> 'type';
      if v_type is null or v_type not in ('asset', 'liability', 'equity', 'income', 'cost_of_sales', 'expense') then
        raise exception 'rejected: bad payload';
      end if;
      if (select count(*) from books_accounts where shop_id = v_shop) >= 500 then
        raise exception 'rejected: at most 500 accounts';
      end if;
      v_code := nullif(btrim(coalesce(p ->> 'code', '')), '');
      if v_code is null then
        v_code := case v_type when 'asset' then '1600' when 'liability' then '2600' when 'equity' then '3300'
                              when 'income' then '4300' when 'cost_of_sales' then '5300' else '6200' end;
        while exists (select 1 from books_accounts where shop_id = v_shop and code = v_code) loop
          v_code := (v_code::integer + 1)::text;
        end loop;
      elsif v_code !~ '^[0-9]{3,6}$' then
        raise exception 'rejected: an account number is 3 to 6 digits';
      elsif exists (select 1 from books_accounts where shop_id = v_shop and code = v_code) then
        raise exception 'rejected: that account number is taken';
      end if;
      insert into books_accounts (shop_id, code, name, type) values (v_shop, v_code, v_name, v_type) returning id into v_id;
      perform app.audit_write(v_shop, 'books.account_add', 'books_account', v_id::text, null, jsonb_build_object('code', v_code, 'name', v_name));
      return jsonb_build_object('id', v_id, 'code', v_code);
    end if;
    select * into v_account from books_accounts where shop_id = v_shop and id = app.po_uuid(p, 'id');
    if not found then
      raise exception 'rejected: no such account';
    end if;
    if v_account.system_key is not null then
      raise exception 'rejected: that account is used by the till postings and is locked';
    end if;
    if v_op = 'account_rename' then
      update books_accounts set name = v_name where shop_id = v_shop and id = v_account.id;
    else
      update books_accounts set hidden = coalesce((p -> 'hidden') = 'true'::jsonb, false) where shop_id = v_shop and id = v_account.id;
    end if;
    perform app.audit_write(v_shop, 'books.' || v_op, 'books_account', v_account.id::text,
      jsonb_build_object('name', v_account.name, 'hidden', v_account.hidden), jsonb_build_object('name', v_name, 'hidden', p -> 'hidden'));
    return jsonb_build_object('id', v_account.id);
  end if;

  if v_op = 'opening' then
    if app.books_month_locked(v_shop, st.start_date) then
      raise exception 'rejected: the first month is locked; unlock it to change the opening balances';
    end if;
    v_amounts := coalesce(p -> 'amounts', '{}');
    if jsonb_typeof(v_amounts) <> 'object' then
      raise exception 'rejected: bad payload';
    end if;
    -- What you have is a debit; what you owe, and what you put in, a credit.
    for r in select * from (values ('cash', 1), ('bank', 1), ('inventory', 1), ('ingredients', 1), ('receivables', 1),
                                   ('equipment', 1), ('deposits_paid', 1), ('payables', -1), ('loans', -1), ('deposits', -1),
                                   ('store_credit', -1), ('sst', -1), ('capital', -1)) as v (key, sign) loop
      v_sen := app.books_amount(v_amounts, r.key) * r.sign;
      v_total := v_total + v_sen;
      v_lines := v_lines || app.books_line(r.key, v_sen);
    end loop;
    v_lines := v_lines || app.books_line('opening_difference', -v_total);
    if app.books_opening_entry(v_shop) is not null then
      perform app.books_reverse(v_shop, app.books_opening_entry(v_shop), 'Opening balances replaced');
    end if;
    v_id := app.books_add_entry(v_shop, st.start_date, 'opening',
      'opening#' || (select count(*) + 1 from journal_entries where shop_id = v_shop and source_type = 'opening'),
      'Opening balances', v_lines);
    perform app.audit_write(v_shop, 'books.opening', 'books', 'books', null, v_amounts);
    return jsonb_build_object('entry', v_id, 'differenceSen', v_total);
  end if;

  if v_op = 'manual' then
    v_reason := btrim(coalesce(p ->> 'reason', ''));
    v_req := btrim(coalesce(p ->> 'request_id', ''));
    if v_reason = '' or char_length(v_reason) > 200 then
      raise exception 'rejected: say why, in up to 200 letters';
    end if;
    if v_req = '' or char_length(v_req) > 80 then
      raise exception 'rejected: bad payload';
    end if;
    select id into v_id from journal_entries where shop_id = v_shop and source_type = 'manual' and source_id = v_req;
    if found then
      return jsonb_build_object('entry', v_id);
    end if;
    v_start := app.books_date(p, 'date');
    if v_start < st.start_date or v_start > v_today then
      raise exception 'rejected: the date must be between the start of the books and today';
    end if;
    if app.books_month_locked(v_shop, v_start) then
      raise exception 'rejected: that month is locked';
    end if;
    if jsonb_typeof(p -> 'lines') is distinct from 'array' or jsonb_array_length(p -> 'lines') not between 2 and 40 then
      raise exception 'rejected: an entry has 2 to 40 lines';
    end if;
    for l in select value from jsonb_array_elements(p -> 'lines') loop
      v_debit := app.books_amount(l, 'debit_sen');
      v_credit := app.books_amount(l, 'credit_sen');
      if (v_debit > 0) = (v_credit > 0) then
        raise exception 'rejected: each line has one amount, on one side';
      end if;
      select * into v_account from books_accounts where shop_id = v_shop and id = app.po_uuid(l, 'account');
      if not found then
        raise exception 'rejected: no such account';
      end if;
      v_lines := v_lines || jsonb_build_object('account', v_account.id, 'sen', v_debit - v_credit);
    end loop;
    v_id := app.books_add_entry(v_shop, v_start, 'manual', v_req, v_reason, v_lines);
    if v_id is null then
      raise exception 'rejected: the lines cancel each other out';
    end if;
    perform app.audit_write(v_shop, 'books.journal', 'journal_entry', v_id::text, null, jsonb_build_object('reason', v_reason, 'date', v_start));
    return jsonb_build_object('entry', v_id);
  end if;

  if v_op = 'reverse' then
    v_reason := btrim(coalesce(p ->> 'reason', ''));
    if v_reason = '' or char_length(v_reason) > 200 then
      raise exception 'rejected: say why, in up to 200 letters';
    end if;
    select * into v_entry from journal_entries where shop_id = v_shop and id = app.po_uuid(p, 'entry_id');
    if not found then
      raise exception 'rejected: no such entry';
    end if;
    if v_entry.source_type not in ('manual', 'opening') then
      raise exception 'rejected: only journals and opening balances are reversed by hand';
    end if;
    v_id := app.books_reverse(v_shop, v_entry.id, v_reason);
    perform app.audit_write(v_shop, 'books.reverse', 'journal_entry', v_entry.id::text, null, jsonb_build_object('reason', v_reason));
    return jsonb_build_object('entry', v_id);
  end if;

  -- lock, unlock
  v_month := app.books_date(p, 'month');
  v_reason := btrim(coalesce(p ->> 'reason', ''));
  if extract(day from v_month) <> 1 or v_month < date_trunc('month', st.start_date)::date then
    raise exception 'rejected: bad month';
  end if;
  if v_reason = '' or char_length(v_reason) > 300 then
    raise exception 'rejected: say why, in up to 300 letters';
  end if;
  if app.books_month_locked(v_shop, v_month) = (v_op = 'lock') then
    return app.books_status(v_shop);
  end if;
  if v_op = 'lock' then
    if (v_month + interval '1 month')::date > v_today then
      raise exception 'rejected: a month can be locked after it has ended';
    end if;
    if not st.enabled then
      raise exception 'rejected: switch bookkeeping on first';
    end if;
    perform app.books_post(v_shop, 1000);
    if exists (select 1 from app.books_sources s cross join lateral app.books_pending(v_shop, s.source_type, false, 1) c
                where c.source_date < (v_month + interval '1 month')::date) then
      -- What was posted stays; the caller is told to carry on.
      return app.books_status(v_shop) || jsonb_build_object('catchingUp', true);
    end if;
    if coalesce((p -> 'accept_errors') <> 'true'::jsonb, true)
       and exists (select 1 from books_errors where shop_id = v_shop and source_date < (v_month + interval '1 month')::date) then
      raise exception 'rejected: some records of that month could not be booked';
    end if;
  end if;
  insert into books_period_events (shop_id, month, seq, locked, reason, by_user, by_label)
  values (v_shop, v_month, (select coalesce(max(seq), 0) + 1 from books_period_events where shop_id = v_shop and month = v_month),
          v_op = 'lock', v_reason, auth.uid(), app.user_label());
  perform app.audit_write(v_shop, 'books.' || v_op, 'books_month', v_month::text, null, jsonb_build_object('reason', v_reason));
  return app.books_status(v_shop);
end
$$;

revoke all on function app.books_is_owner(uuid), app.books_is_accountant(uuid), app.books_date(jsonb, text), app.books_amount(jsonb, text), app.books_max_sen(),
  app.books_equity_gate(uuid), app.books_before_start(uuid, date),
  app.books_balance(uuid, text[], date), app.books_pos_stock(uuid, date), app.books_check(uuid, date, date),
  app.books_opening_suggest(uuid, date), app.books_opening_entry(uuid), app.books_entry_json(uuid, journal_entries), app.books_status(uuid),
  bo_books(jsonb), bo_books_write(jsonb)
  from public, anon, authenticated;
grant execute on function bo_books(jsonb), bo_books_write(jsonb) to authenticated;

select app.apply_permission_gates();
