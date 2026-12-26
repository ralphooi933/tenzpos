-- Bank, cash and expenses, part 2: what the documents book, the bank position, and their lines in "Check the books".
--
-- Posting table (Dr = debit, Cr = credit):
--   expense        Dr the category's account   Cr the drawer, petty cash, the bank account, or the owner's money (capital)
--   money_move     Dr destination (amount less fee), Dr bank and payment fees (fee)   Cr source (amount)
--                  owner as a source is capital, as a destination drawings
--   shift_gap      a shift opened with more than the one before left: Dr cash  Cr drawer money not explained yet
-- "The drawer" is app.books_drawer_key: 'drawer_open', or 'cash' when no till saw the money.

insert into app.books_sources (source_type, ord) values ('expense', 300), ('money_move', 310), ('drawer_redo', 890), ('shift_gap', 900);

-- The account with that system key, making what is missing. 'bank_b', 'bank_c'... are further bank accounts.
create function app.b5_account(p_shop uuid, p_key text) returns uuid
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v uuid;
  v_code integer := 1101;
  b bank_accounts;
begin
  select id into v from books_accounts where shop_id = p_shop and system_key = p_key;
  if v is not null then
    return v;
  end if;
  perform app.books_seed_accounts(p_shop);
  select id into v from books_accounts where shop_id = p_shop and system_key = p_key;
  if v is not null then
    return v;
  end if;
  select * into b from bank_accounts where shop_id = p_shop and ledger_key = p_key;
  if not found then
    return app.books_account(p_shop, p_key);
  end if;
  while exists (select 1 from books_accounts where shop_id = p_shop and code = v_code::text) loop
    v_code := v_code + 1;
  end loop;
  insert into books_accounts (shop_id, code, name, type, system_key)
  values (p_shop, v_code::text, left('Bank: ' || b.name || coalesce(' (ends ' || b.last4 || ')', ''), 80), 'asset', p_key)
  returning id into v;
  return v;
end
$$;

-- An account the chart starts with that has no system key (B1's rent, wages...), found by its number.
create function app.b5_code_account(p_shop uuid, p_code text, p_type text, p_name text) returns uuid
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v uuid;
  v_code integer := p_code::integer;
begin
  perform app.books_seed_accounts(p_shop);
  select id into v from books_accounts where shop_id = p_shop and code = p_code and type = p_type;
  if v is not null then
    return v;
  end if;
  while exists (select 1 from books_accounts where shop_id = p_shop and code = v_code::text) loop
    v_code := v_code + 1;
  end loop;
  insert into books_accounts (shop_id, code, name, type) values (p_shop, v_code::text, p_name, p_type) returning id into v;
  return v;
end
$$;

-- The categories, in plain words. The screens have the same list (src/backoffice/services/moneyBooks.ts).
create function app.b5_category(p_category text) returns table (code text, label text)
language sql immutable set search_path = pg_catalog
as $$
  select v.code, v.label from (values
    ('rent', '6000', 'Rent'), ('stall_rent', '6000', 'Stall or booth rent'), ('wages', '6010', 'Salaries and wages'),
    ('helpers', '6010', 'Helpers'), ('epf', '6020', 'EPF, SOCSO and EIS'), ('utilities', '6030', 'Electricity and water'),
    ('phone', '6040', 'Phone and internet'), ('marketing', '6050', 'Marketing'), ('repairs', '6060', 'Repairs and maintenance'),
    ('supplies', '6070', 'Packaging and supplies'), ('transport', '6080', 'Transport'), ('bank_fees', '6090', 'Bank and payment fees'),
    ('licences', '6100', 'Licences and permits'), ('stock', '6500', 'Stock or ingredients bought'), ('other', '6990', 'Other'))
    as v (key, code, label)
   where v.key = p_category
$$;

create function app.b5_category_account(p_shop uuid, p_category text) returns uuid
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  c record;
begin
  select * into c from app.b5_category(p_category);
  if c.code is null then
    raise exception 'rejected: unknown kind of expense';
  end if;
  if p_category = 'stock' then
    return app.b5_account(p_shop, 'stock_bought');
  end if;
  if p_category = 'marketing' then
    return app.b5_account(p_shop, 'goodwill');
  end if;
  return app.b5_code_account(p_shop, c.code, 'expense', c.label);
end
$$;

create function app.b5_bank_key(p_shop uuid, p_bank uuid) returns text
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce((select ledger_key from bank_accounts where shop_id = p_shop and id = p_bank), 'bank')
$$;

create function app.b5_pot_account(p_shop uuid, p_pot text, p_bank uuid, p_source boolean) returns uuid
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if p_pot = 'owner' then
    return case when p_source then app.b5_account(p_shop, 'capital')
                else app.b5_code_account(p_shop, '3100', 'equity', 'Money the owner took out (drawings)') end;
  end if;
  return app.b5_account(p_shop, case p_pot when 'petty' then 'petty_cash' when 'bank' then app.b5_bank_key(p_shop, p_bank)
    when 'opening' then 'opening_difference' else p_pot end);
end
$$;

-- ---------------------------------------------------------------------------
-- Between two shifts. An outlet has one open shift at a time, so it has one drawer, whichever of its tablets uses it.
-- ---------------------------------------------------------------------------
-- What the till's own records did to a shift's drawer; with p_before, only those dated before that day. A store credit
-- top-up carries no shift: it belongs to the outlet its tablet was in, and to the last shift opened there before it.
create function app.books_shift_moved(p_shop uuid, p_shift text, p_before date default null) returns bigint
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select (coalesce((select sum(case kind when 'cash_in' then sen else -sen end) from cash_movements
                   where shop_id = p_shop and shift_id = p_shift and (p_before is null or app.books_day(created_at) < p_before)), 0)
      + coalesce((select sum(total_sen - deposit_sen) from sales
                   where shop_id = p_shop and shift_id = p_shift and app.books_method_key(p_shop, payment_method) = 'cash'
                     and (p_before is null or business_date < p_before)), 0)
      - coalesce((select sum(total_sen) from refunds
                   where shop_id = p_shop and shift_id = p_shift and app.books_method_key(p_shop, method) = 'cash'
                     and (p_before is null or app.books_day(created_at) < p_before)), 0)
      + coalesce((select sum(case kind when 'taken' then sen else -sen end) from deposit_events
                   where shop_id = p_shop and shift_id = p_shift and kind in ('taken', 'refunded')
                     and app.books_method_key(p_shop, method) = 'cash' and (p_before is null or app.books_day(created_at) < p_before)), 0)
      + coalesce((select sum(c.amount_sen) from credit_ledger c
                   where c.shop_id = p_shop and c.kind = 'topup' and c.device_id <> 'BO' and c.created_at >= s.opened_at
                     and app.books_method_key(p_shop, c.method) = 'cash' and (p_before is null or app.books_day(c.created_at) < p_before)
                     and p_shift = (select h.id from shifts h
                                     where h.shop_id = p_shop and h.outlet_id = app.device_outlet_at(p_shop, c.device_id, c.created_at)
                                       and h.opened_at <= c.created_at order by h.opened_at desc, h.id desc limit 1)), 0))::bigint
    from shifts s where s.shop_id = p_shop and s.id = p_shift
$$;

-- What a shift ended with: its count, or for one never counted what the till should have held.
create function app.books_shift_end(p_shop uuid, p_shift text) returns bigint
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(s.counted_cash_sen::bigint, s.opening_float_sen + app.books_shift_moved(p_shop, p_shift))
    from shifts s where s.shop_id = p_shop and s.id = p_shift
$$;
-- Money written down as taken from a drawer after a shift's closing (sen above zero) or put into it (below), with the day.
create view app.books_after_rows as
  select shop_id, after_shift_id as shift_id, expense_date as day, amount_sen::bigint as sen
    from expenses where after_shift_id is not null and cancelled_at is null
  union all
  select shop_id, after_shift_id, pay_date, total_sen::bigint from ap_payments where after_shift_id is not null and status = 'done'
  union all
  select shop_id, after_shift_id, move_date, (case when from_pot = 'cash' then amount_sen else fee_sen - amount_sen end)::bigint
    from money_moves where after_shift_id is not null and cancelled_at is null
  union all
  select shop_id, after_shift_id, bought_date, cost_sen::bigint from fixed_assets where after_shift_id is not null and cancelled_at is null
  union all
  select shop_id, proceeds_after_shift_id, disposed_date, -proceeds_sen::bigint
    from fixed_assets where proceeds_after_shift_id is not null and cancelled_at is null
  union all
  -- Cancelled with nothing handed back, it was never put in.
  select shop_id, after_shift_id, receipt_date, -amount_sen::bigint
    from ar_receipts where after_shift_id is not null and (cancelled_date is null or handed_back);
revoke all on app.books_after_rows from public, anon, authenticated, service_role;

create index expenses_after_idx on expenses (shop_id, after_shift_id) where after_shift_id is not null;
create index ap_payments_after_idx on ap_payments (shop_id, after_shift_id) where after_shift_id is not null;
create index money_moves_after_idx on money_moves (shop_id, after_shift_id) where after_shift_id is not null;
create index fixed_assets_after_idx on fixed_assets (shop_id, after_shift_id) where after_shift_id is not null;
create index fixed_assets_proceeds_after_idx on fixed_assets (shop_id, proceeds_after_shift_id) where proceeds_after_shift_id is not null;
create index ar_receipts_after_idx on ar_receipts (shop_id, after_shift_id) where after_shift_id is not null;
create index journal_entries_gap_idx on journal_entries (shop_id, source_id text_pattern_ops) where source_type = 'shift_gap';

-- What the back office wrote down as taken from that drawer after the closing count, less what was put in.
create function app.books_after_sen(p_shop uuid, p_shift text) returns bigint
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(sum(sen), 0)::bigint from app.books_after_rows where shop_id = p_shop and shift_id = p_shift
$$;

-- Money is taken (p_sen) or put in (p_sen below zero) after a shift's closing count. Returns the day the shift closed. The one
-- limit: no more can be taken than was counted. A closing from before the books started is already in the opening cash, so a
-- record inside the books (p_date) cannot name it.
create function app.books_after(p_shop uuid, p_shift text, p_sen bigint, p_date date) returns date
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  s shifts;
  v_left bigint;
begin
  select * into s from shifts where shop_id = p_shop and id = p_shift for update;
  if not found or s.closed_at is null then
    raise exception 'rejected: choose a shift that has been closed';
  end if;
  if app.books_before_start(p_shop, app.books_day(s.closed_at)) and not app.books_before_start(p_shop, p_date) then
    raise exception 'rejected: that shift closed before the books started. Choose "Not recorded at the till" instead';
  end if;
  v_left := greatest(app.books_shift_end(p_shop, p_shift) - app.books_after_sen(p_shop, p_shift), 0);
  if p_sen > v_left then
    raise exception 'rejected: after closing on % only RM % was left in the drawer. Choose "Not recorded at the till" instead',
      to_char(app.books_day(s.closed_at), 'DD/MM/YYYY'), to_char(v_left / 100.0, 'FM999999999990.00');
  end if;
  return app.books_day(s.closed_at);
end
$$;

-- Planned for each shop (here and in app.books_pending_drawer_redo): a plan made without knowing it goes through the
-- journal once for every line.
-- What the books' cash holds as a shift opens on that day, for the shop's first one: the opening balances and what the back
-- office booked straight to cash before the till was used.
create function app.books_cash_before(p_shop uuid, p_day date) returns bigint
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
set plan_cache_mode = force_custom_plan
as $$
  -- A record that was taken back never happened, so what takes it out again counts on the record's own day, not on the day it
  -- was done. Only a payment whose money really was handed back left the drawer on the day of the cancel.
begin
  return (
  select coalesce(sum(l.debit_sen - l.credit_sen), 0)::bigint
    from books_accounts a
    join journal_lines l on l.shop_id = p_shop and l.account_id = a.id
    join journal_entries e on e.shop_id = p_shop and e.id = l.entry_id
    left join journal_entries o on o.shop_id = p_shop and o.id = e.reverses
    left join ar_receipts r on r.shop_id = p_shop and coalesce(o.source_type, e.source_type) = 'ar_receipt_undo'
         and r.id::text = coalesce(o.source_id, e.source_id) and not r.handed_back
   where a.shop_id = p_shop and a.system_key = 'cash' and coalesce(o.source_type, e.source_type) <> 'shift_gap'
     and (coalesce(o.source_type, e.source_type) = 'opening' or coalesce(r.receipt_date, o.source_date, e.source_date) < p_day));
end
$$;

-- What the books' cash got from the opening balances.
create function app.books_opening_cash(p_shop uuid) returns bigint
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(sum(l.debit_sen - l.credit_sen), 0)::bigint
    from books_accounts a
    join journal_lines l on l.shop_id = p_shop and l.account_id = a.id
    join journal_entries e on e.shop_id = p_shop and e.id = l.entry_id
    left join journal_entries o on o.shop_id = p_shop and o.id = e.reverses
   where a.shop_id = p_shop and a.system_key = 'cash' and coalesce(o.source_type, e.source_type) = 'opening'
$$;

-- What was written down, dated from that day, as taken after the closing of a shift that closed before the books started.
create function app.books_prestart_after(p_shop uuid, p_start date, p_from date) returns bigint
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(sum(x.sen), 0)::bigint
    from app.books_after_rows x join shifts s on s.shop_id = p_shop and s.id = x.shift_id
   where x.shop_id = p_shop and x.day >= p_from and app.books_day(s.closed_at) < p_start
$$;

-- Where the books' first difference goes: in a shop with no other outlet that counts (there by then, and switched on or ever
-- used) it is a typing or counting difference in the opening cash.
create function app.books_gap_account(p_shop uuid, p_outlet uuid, p_at timestamptz) returns text
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select case when exists (
      select 1 from outlets o where o.shop_id = p_shop and o.id <> p_outlet and (o.is_default or o.created_at <= p_at)
         and (o.active or exists (select 1 from shifts s where s.shop_id = p_shop and s.outlet_id = o.id)
              or exists (select 1 from books_skipped k where k.shop_id = p_shop and k.source_type = 'drawer_left' and k.outlet_id = o.id)))
    then 'drawer_open' else 'opening_difference' end
$$;

-- What each outlet's drawer was at as the books started: its latest shift opened before that day. A shift running over the
-- day (running) held that much as the day began; otherwise it is what the closing left, and day is when it closed. History
-- clean-up may have deleted the shift: what it kept of it is used.
create function app.books_start_drawers(p_shop uuid, p_start date)
returns table (outlet_id uuid, running boolean, day date, sen bigint)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select x.outlet_id, x.running, x.day,
         (case when x.running then coalesce(x.sen, x.float + app.books_shift_moved(p_shop, x.id, p_start))
               else greatest(coalesce(x.sen, app.books_shift_end(p_shop, x.id)) - app.books_after_sen(p_shop, x.id), 0) end)::bigint
    from (
      select distinct on (y.outlet_id) y.* from (
        select h.outlet_id, h.opened_at as at, h.id, h.closed_at is null or app.books_day(h.closed_at) >= p_start as running,
               app.books_day(coalesce(h.closed_at, h.opened_at)) as day, h.opening_float_sen::bigint as float, null::bigint as sen
          from shifts h where h.shop_id = p_shop and h.opened_at < p_start::timestamp at time zone 'Asia/Kuala_Lumpur'
        union all
        select k.outlet_id, k.at, k.source_id, k.source_type = 'drawer_held', k.day, null, k.sen
          from books_skipped k
         where k.shop_id = p_shop
           and (k.source_type = 'drawer_held' and k.day = p_start
             or k.source_type = 'drawer_left' and k.day < p_start and k.at < p_start::timestamp at time zone 'Asia/Kuala_Lumpur')
      ) y order by y.outlet_id, y.at desc, y.id desc, y.running desc) x
$$;

-- For each shift inside the books: how much more (or less, below zero) it opened with than was left in its outlet's drawer,
-- and the account that difference goes against. A shift with no earlier one inside the books has nothing to compare with.
-- The first such one (is_first) is compared with the cash the books start with, less what the drawers of shifts running over
-- the start day held then; the others are all new money. While a shift ran over the start, only an outlet that was there at
-- the start can give the first one.
-- The row 'start' is what the drawers of shifts running over the start held, less the opening cash. It counts only while
-- there is no first shift to compare with. A drawer that was closed at the start holds part of the opening cash too, so the
-- row waits for an outlet that is switched on and closed within the 7 days before the start.
-- Where history clean-up deleted shifts, what it kept of them is used (app.books_before_cleanup).
-- p_only: just that one row. float_sen: what the drawer held; as_of: the day the opening cash was looked at.
create function app.books_shift_gaps(p_shop uuid, p_only text default null)
returns table (shift_id text, day date, sen bigint, other text, is_first boolean, float_sen bigint, as_of date)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  with start as (
    select d, d::timestamp at time zone 'Asia/Kuala_Lumpur' as at, (d + 1)::timestamp at time zone 'Asia/Kuala_Lumpur' as next_at
      from (select coalesce((select start_date from books_settings where shop_id = p_shop), date '2000-01-01') as d) x
  ),
  kept as materialized (
    select k.source_type, k.source_id, k.outlet_id, k.at, k.day, k.sen from books_skipped k
     where k.shop_id = p_shop and k.source_type in ('drawer_left', 'gap_done')
  ),
  pre as materialized (select x.* from start cross join lateral app.books_start_drawers(p_shop, start.d) x),
  -- What the drawers of shifts running over the start day held as that day began. It is part of the opening cash.
  held as materialized (select outlet_id, sen from pre where running),
  sh as (
    select h.id, h.outlet_id, h.opening_float_sen::bigint as float, h.opened_at, app.books_day(h.opened_at) as day,
           lag(h.id) over w as before_id, lag(h.closed_at) over w as before_closed, lag(h.opened_at) over w as before_opened,
           lag(h.counted_cash_sen::bigint) over w as before_counted
      from shifts h where h.shop_id = p_shop
    window w as (partition by h.outlet_id order by h.opened_at, h.id)
  ),
  booked as (
    select sh.*, k.source_id as kept_id, k.sen as kept_sen,
           case when k.source_id is not null then k.day >= start.d
                else coalesce(app.books_day(coalesce(sh.before_closed, sh.before_opened)) >= start.d, false) end as follows
      from start
      join sh on sh.day >= start.d
      -- A deleted shift between this one and the one before it here.
      left join lateral (
        select x.source_id, x.sen, x.day from kept x
         where x.source_type = 'drawer_left' and x.outlet_id = sh.outlet_id and x.at < sh.opened_at
           and (sh.before_opened is null or x.at > sh.before_opened)
         order by x.at desc, x.source_id desc limit 1) k on true
  ),
  eligible as (
    select b.*, not b.follows and (not exists (select 1 from held) or exists (
             select 1 from outlets o, start where o.shop_id = p_shop and o.id = b.outlet_id
                and (o.is_default or o.created_at < start.next_at))) as may
      from booked b
  ),
  -- Once history clean-up has frozen the first difference, no other shift takes its place.
  frozen as (select k.* from kept k, start where k.source_type = 'gap_done' and k.day >= start.d),
  numbered as materialized (
    select e.*, e.may and row_number() over (partition by e.may order by e.opened_at, e.id) = 1
             and not exists (select 1 from frozen) as first
      from eligible e
  )
  select n.id, n.day, (n.float - case
           when n.follows then coalesce(n.kept_sen, n.before_counted, app.books_shift_end(p_shop, n.before_id))
                               - app.books_after_sen(p_shop, coalesce(n.kept_id, n.before_id))
           when n.first then app.books_cash_before(p_shop, c.as_of) - app.books_prestart_after(p_shop, start.d, c.as_of) - c.held
           else 0 end)::bigint,
         -- By the outlets there were when the shift opened, so adding one later changes nothing.
         case when n.first then app.books_gap_account(p_shop, n.outlet_id, n.opened_at) else 'drawer_open' end,
         n.first, n.float, case when n.first then c.as_of end
    from numbered n
   cross join start
   cross join lateral (
      select case when count(*) > 0 then start.d else n.day end as as_of, coalesce(sum(h.sen), 0)::bigint as held
        from held h where h.outlet_id <> n.outlet_id) c
   where (p_only is null or n.id = p_only)
     and not exists (select 1 from books_skipped k where k.shop_id = p_shop and k.source_type = 'gap_done' and k.source_id = n.id)
  union all
  select f.source_id, app.books_day(f.at), (f.sen - app.books_cash_before(p_shop, f.day))::bigint,
         app.books_gap_account(p_shop, f.outlet_id, f.at), true, f.sen, f.day
    from frozen f where p_only is null or f.source_id = p_only
  union all
  select 'start', start.d,
         (case when h.n > 0 and not exists (select 1 from frozen) and not exists (select 1 from numbered where first)
                    and not exists (
                      select 1 from pre x join outlets o on o.shop_id = p_shop and o.id = x.outlet_id
                       where not x.running and x.day >= start.d - 7 and o.active and (o.is_default or o.created_at < start.next_at))
               then h.sen - app.books_cash_before(p_shop, start.d) else 0 end)::bigint,
         'opening_difference', true, h.sen, start.d
    from start, (select count(*) as n, coalesce(sum(sen), 0)::bigint as sen from held) h
   where p_only is null or p_only = 'start'
$$;

-- The opening cash to offer: with it the first difference and the first floats of the other outlets cancel out. To what the
-- first shift (or, with none yet, the drawers running over the start) calls for, each other outlet there at the start adds its
-- first float inside the books, or else what its closing of the 7 days before the start left, if it is switched on.
create function app.books_suggest_cash(p_shop uuid) returns bigint
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  with start as (
    select d, d::timestamp at time zone 'Asia/Kuala_Lumpur' as at, (d + 1)::timestamp at time zone 'Asia/Kuala_Lumpur' as next_at
      from (select coalesce((select start_date from books_settings where shop_id = p_shop), date '2000-01-01') as d) x
  ),
  one as materialized (
    select g.shift_id, g.sen from app.books_shift_gaps(p_shop) g where g.is_first and g.shift_id <> 'start' order by g.day limit 1
  ),
  its_outlet as (
    select coalesce(
      (select s.outlet_id from one join shifts s on s.shop_id = p_shop and s.id = one.shift_id),
      (select k.outlet_id from one join books_skipped k on k.shop_id = p_shop and k.source_type = 'gap_done' and k.source_id = one.shift_id)) as id
  ),
  opened as (
    select distinct on (y.outlet_id) y.outlet_id, y.float from (
      select h.outlet_id, h.opened_at as at, h.id, h.opening_float_sen::bigint as float
        from shifts h, start where h.shop_id = p_shop and h.opened_at >= start.at
      union all
      select k.outlet_id, k.at, k.source_id, k.sen from books_skipped k, start
       where k.shop_id = p_shop and k.source_type = 'drawer_first' and k.day = start.d
    ) y order by y.outlet_id, y.at, y.id
  )
  select greatest(
    coalesce((select app.books_opening_cash(p_shop) + sen from one), (select g.float_sen from app.books_shift_gaps(p_shop, 'start') g), 0)
    + coalesce((
        select sum(coalesce(f.float, case when o.active and p.day >= start.d - 7 then p.sen end, 0))
          from start
          join outlets o on o.shop_id = p_shop and (o.is_default or o.created_at < start.next_at)
          left join opened f on f.outlet_id = o.id
          left join lateral app.books_start_drawers(p_shop, start.d) p on p.outlet_id = o.id
         where not coalesce(p.running, false) and o.id is distinct from (select id from its_outlet)), 0), 0)::bigint
$$;
select app.patch_function_text('app.books_opening_suggest(uuid,date)'::regprocedure,
  $find$'cash', 0$find$, $new$'cash', app.books_suggest_cash(p_shop)$new$);

-- What the books already hold for it, on one account. Its entries are 'shift id#n'.
create function app.books_gap_booked(p_shop uuid, p_shift text, p_key text default 'cash') returns bigint
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(sum(l.debit_sen - l.credit_sen), 0)::bigint
    from journal_entries e
    join journal_lines l on l.shop_id = p_shop and l.entry_id = e.id
    join books_accounts a on a.shop_id = p_shop and a.id = l.account_id and a.system_key = p_key
   where e.shop_id = p_shop and e.source_type = 'shift_gap'
     and e.source_id ~>=~ (p_shift || '#') and e.source_id ~<~ (p_shift || '$')
$$;

-- Like a corrected count: only the change is booked, as 'shift id#n'.
create function app.books_pending_shift_gap(p_shop uuid, p_from date) returns table (source_id text, source_date date)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  with booked as materialized (
    select regexp_replace(e.source_id, '#[0-9]+$', '') as id, count(distinct e.id) as n,
           coalesce(sum(l.debit_sen - l.credit_sen) filter (where a.system_key = 'cash'), 0) as cash,
           coalesce(sum(l.debit_sen - l.credit_sen) filter (where a.system_key = 'drawer_open'), 0) as drawer_open,
           coalesce(sum(l.debit_sen - l.credit_sen) filter (where a.system_key = 'opening_difference'), 0) as opening_difference
      from journal_entries e
      join journal_lines l on l.shop_id = p_shop and l.entry_id = e.id
      join books_accounts a on a.shop_id = p_shop and a.id = l.account_id
     where e.shop_id = p_shop and e.source_type = 'shift_gap'
     group by 1
  )
  select g.shift_id || '#' || (coalesce(b.n, 0) + 1), g.day
    from app.books_shift_gaps(p_shop) g left join booked b on b.id = g.shift_id
   where g.day >= p_from and (g.sen <> coalesce(b.cash, 0)
      or -g.sen <> coalesce(case g.other when 'drawer_open' then b.drawer_open else b.opening_difference end, 0))
$$;

create function app.books_post_shift_gap(p_shop uuid, p_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  g record;
  v_lines jsonb;
begin
  select * into g from app.books_shift_gaps(p_shop, regexp_replace(p_id, '#[0-9]+$', ''));
  if not found then
    return;
  end if;
  -- What each account should hold for this shift, less what it holds.
  select jsonb_agg(app.books_line(k.key, case k.key when 'cash' then g.sen when g.other then -g.sen else 0 end
                                           - app.books_gap_booked(p_shop, g.shift_id, k.key))) into v_lines
    from (values ('cash'), ('drawer_open'), ('opening_difference')) as k (key);
  perform app.books_add_entry(p_shop, g.day, 'shift_gap', p_id,
    case g.shift_id when 'start' then 'Drawer cash when the books started' else 'Drawer changed between two shifts' end, v_lines);
end
$$;

-- A back-office record booked straight to cash because the shop had no till on that day, and till records for that day or
-- earlier have arrived since: booked again, against the drawer money not explained yet.
create function app.books_pending_drawer_redo(p_shop uuid, p_from date) returns table (source_id text, source_date date)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
set plan_cache_mode = force_custom_plan
as $$
begin
  return query
  select e.id::text, e.source_date
    from books_accounts a
    join journal_lines l on l.shop_id = p_shop and l.account_id = a.id
    join journal_entries e on e.shop_id = p_shop and e.id = l.entry_id
   where a.shop_id = p_shop and a.system_key = 'cash' and e.source_date >= p_from and e.source_date >= (select app.books_till_day(p_shop))
     and not exists (select 1 from journal_entries r where r.shop_id = p_shop and r.reverses = e.id)
     and case e.source_type
       when 'expense' then exists (select 1 from expenses x where x.shop_id = p_shop and x.id::text = e.source_id
                                     and x.paid_from = 'drawer' and x.after_shift_id is null)
       when 'money_move' then exists (select 1 from money_moves x where x.shop_id = p_shop and x.id::text = e.source_id
                                     and x.after_shift_id is null and (x.from_pot = 'cash') <> (x.to_pot = 'cash'))
       when 'ap_payment' then exists (select 1 from ap_payments x where x.shop_id = p_shop and x.id::text = e.source_id
                                     and x.method = 'cash_drawer' and x.after_shift_id is null)
       when 'ar_receipt' then exists (select 1 from ar_receipts x where x.shop_id = p_shop and x.id::text = e.source_id
                                     and x.method = 'cash' and not x.kept_apart and x.after_shift_id is null)
       -- Cancelled with nothing handed back: taken back where the payment went.
       when 'ar_receipt_undo' then exists (select 1 from ar_receipts x where x.shop_id = p_shop and x.id::text = e.source_id
                                     and x.method = 'cash' and not x.kept_apart and (x.handed_back
                                       or (x.after_shift_id is null and x.receipt_date >= (select app.books_till_day(p_shop)))))
       when 'asset' then exists (select 1 from fixed_assets x where x.shop_id = p_shop and x.id::text = e.source_id
                                     and x.paid_from = 'cash' and x.after_shift_id is null)
       when 'asset_dispose' then exists (select 1 from fixed_assets x where x.shop_id = p_shop
                                     and x.id::text = split_part(e.source_id, ':', 1)
                                     and x.proceeds_to = 'cash' and x.proceeds_after_shift_id is null)
       when 'sale' then exists (select 1 from sales x where x.shop_id = p_shop and x.id = e.source_id and x.device_id = 'BO')
       when 'refund' then exists (select 1 from refunds x where x.shop_id = p_shop and x.id = e.source_id and x.device_id = 'BO')
       when 'credit' then exists (select 1 from credit_ledger x where x.shop_id = p_shop and x.id = e.source_id
                                     and (x.device_id is null or x.device_id = 'BO'))
       else false end;
end
$$;

create function app.books_post_drawer_redo(p_shop uuid, p_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  e journal_entries;
begin
  select * into e from journal_entries where shop_id = p_shop and id = p_id::uuid;
  if found then
    perform app.books_redo(p_shop, e.source_type, e.source_id);
  end if;
end
$$;

create function app.books_pending_expense(p_shop uuid, p_from date) returns table (source_id text, source_date date)
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select x.id::text, x.expense_date from expenses x where x.shop_id = p_shop and x.expense_date >= p_from and x.cancelled_at is null
$$;

create function app.books_post_expense(p_shop uuid, p_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  x expenses;
  v_from uuid;
begin
  select * into x from expenses where shop_id = p_shop and id = p_id::uuid and cancelled_at is null;
  if not found then
    return;
  end if;
  v_from := case x.paid_from
    when 'own' then app.b5_account(p_shop, 'capital')
    when 'drawer' then app.b5_account(p_shop, app.books_drawer_key(p_shop, x.expense_date, x.after_shift_id))
    else app.b5_pot_account(p_shop, x.paid_from, x.bank_account_id, true) end;
  perform app.books_put(p_shop, x.expense_date, 'expense', x.id::text,
    'Expense: ' || (select label from app.b5_category(x.category)) || case when x.payee <> '' then ' - ' || x.payee else '' end,
    jsonb_build_array(
      jsonb_build_object('account', app.b5_category_account(p_shop, x.category), 'sen', x.amount_sen),
      jsonb_build_object('account', v_from, 'sen', -x.amount_sen)));
end
$$;

create function app.b5_pot_label(p_shop uuid, p_pot text, p_bank uuid) returns text
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select case p_pot when 'cash' then 'the drawer' when 'petty' then 'petty cash' when 'owner' then 'the owner'
    when 'bank' then coalesce((select name from bank_accounts where shop_id = p_shop and id = p_bank), 'the bank')
    when 'card_clearing' then 'card payments' when 'ewallet_clearing' then 'e-wallet payments'
    when 'other_clearing' then 'other payments'
    when 'other_income' then 'other income' else 'before the books started' end
$$;

create function app.books_pending_money_move(p_shop uuid, p_from date) returns table (source_id text, source_date date)
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select m.id::text, m.move_date from money_moves m where m.shop_id = p_shop and m.move_date >= p_from and m.cancelled_at is null
$$;

create function app.books_post_money_move(p_shop uuid, p_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  m money_moves;
  v_lines jsonb;
  v_from uuid;
  v_to uuid;
begin
  select * into m from money_moves where shop_id = p_shop and id = p_id::uuid and cancelled_at is null;
  if not found then
    return;
  end if;
  v_from := case when m.from_pot = 'cash' then app.b5_account(p_shop, app.books_drawer_key(p_shop, m.move_date, m.after_shift_id))
                 else app.b5_pot_account(p_shop, m.from_pot, m.from_bank_account_id, true) end;
  -- From one drawer's closing into the drawer in use: only the first side is "after closing".
  v_to := case when m.to_pot = 'cash' then app.b5_account(p_shop,
                     app.books_drawer_key(p_shop, m.move_date, case when m.from_pot <> 'cash' then m.after_shift_id end))
               else app.b5_pot_account(p_shop, m.to_pot, m.to_bank_account_id, false) end;
  v_lines := jsonb_build_array(
    jsonb_build_object('account', v_to, 'sen', m.amount_sen - m.fee_sen),
    jsonb_build_object('account', v_from, 'sen', -m.amount_sen));
  if m.fee_sen > 0 then
    v_lines := v_lines || jsonb_build_object('account', app.b5_category_account(p_shop, 'bank_fees'), 'sen', m.fee_sen);
  end if;
  perform app.books_put(p_shop, m.move_date, 'money_move', m.id::text,
    'From ' || app.b5_pot_label(p_shop, m.from_pot, m.from_bank_account_id) || ' to '
      || app.b5_pot_label(p_shop, m.to_pot, m.to_bank_account_id) || case when m.note <> '' then ' - ' || m.note else '' end,
    v_lines);
end
$$;

-- The journal lines of one bank account that a statement could show: opening balances and cancelled pairs are left out.
create function app.b5_book_lines(p_shop uuid, p_bank uuid, p_to date)
returns table (id uuid, day date, memo text, source text, source_id text, sen bigint)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select l.id, e.source_date, e.memo, e.source_type, e.source_id, l.debit_sen - l.credit_sen
    from bank_accounts b
    join books_accounts a on a.shop_id = p_shop and a.system_key = b.ledger_key
    join journal_lines l on l.shop_id = p_shop and l.account_id = a.id
    join journal_entries e on e.shop_id = p_shop and e.id = l.entry_id
   where b.shop_id = p_shop and b.id = p_bank and e.source_date <= p_to and e.source_type not in ('opening', 'reversal')
     and not exists (select 1 from journal_entries r where r.shop_id = p_shop and r.reverses = e.id)
     and not (e.source_type = 'money_move' and exists (select 1 from money_moves m where m.shop_id = p_shop and m.id::text = e.source_id
                                                          and m.from_pot = 'opening'))
$$;

-- Where a bank account stands against its statement on a day. Money in the books that the statement does not show yet is
-- taken off; booksSen - statement is then 0 when everything on the statement is also in the books.
create function app.b5_bank_position(p_shop uuid, p_bank uuid, p_to date) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_start date := coalesce((select start_date from books_settings where shop_id = p_shop), date '2000-01-01');
  v_key text := app.b5_bank_key(p_shop, p_bank);
  v_books bigint;
  v_book_open bigint;
  v_bank_open bigint;
  v_bank_n integer;
begin
  select coalesce(sum(l.debit_sen - l.credit_sen), 0)::bigint into v_books
    from books_accounts a
    join journal_lines l on l.shop_id = p_shop and l.account_id = a.id
    join journal_entries e on e.shop_id = p_shop and e.id = l.entry_id
   where a.shop_id = p_shop and a.system_key = v_key and e.source_date <= p_to;
  select coalesce(sum(k.sen), 0)::bigint into v_book_open
    from app.b5_book_lines(p_shop, p_bank, p_to) k
   where not exists (select 1 from bank_matches m join bank_lines s on s.shop_id = p_shop and s.id = m.bank_line_id
                      where m.shop_id = p_shop and m.journal_line_id = k.id and m.removed_at is null and s.line_date <= p_to);
  select coalesce(sum(s.amount_sen), 0)::bigint, count(*)::integer into v_bank_open, v_bank_n
    from bank_lines s
   where s.shop_id = p_shop and s.bank_account_id = p_bank and s.removed_at is null and s.line_date between v_start and p_to
     and not exists (select 1 from bank_matches m
                       join journal_lines l on l.shop_id = p_shop and l.id = m.journal_line_id
                       join journal_entries e on e.shop_id = p_shop and e.id = l.entry_id
                      where m.shop_id = p_shop and m.bank_line_id = s.id and m.removed_at is null and e.source_date <= p_to);
  return jsonb_build_object('booksSen', v_books, 'bookOnlySen', v_book_open, 'bankOnlySen', v_bank_open, 'bankOnlyCount', v_bank_n,
                            'adjustedSen', v_books - v_book_open);
end
$$;

-- "Check the books": one line per bank account whose statement balance was confirmed, the newest one up to the end date.
create function app.b5_check_rows(p_shop uuid, p_to date) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(jsonb_agg(jsonb_build_object('key', 'bank_' || x.ledger_key,
           'label', 'Bank: ' || x.name || ', statement of ' || to_char(x.statement_date, 'DD/MM/YYYY') || ' against the books',
           'posSen', x.balance_sen, 'booksSen', (x.pos ->> 'adjustedSen')::bigint,
           'diffSen', (x.pos ->> 'adjustedSen')::bigint - x.balance_sen, 'otherSen', 0, 'at', 'period') order by x.ledger_key), '[]')
    from (
      select b.name, b.ledger_key, s.statement_date, s.balance_sen, app.b5_bank_position(p_shop, b.id, s.statement_date) as pos
        from bank_accounts b
        cross join lateral (select statement_date, balance_sen from bank_statement_balances
                             where shop_id = p_shop and bank_account_id = b.id and statement_date <= p_to
                             order by statement_date desc, seq desc limit 1) s
       where b.shop_id = p_shop) x
$$;

create function app.b5_bank_keys(p_shop uuid) returns text[]
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select array_prepend('bank', coalesce((select array_agg(ledger_key) from bank_accounts where shop_id = p_shop and ledger_key <> 'bank'), '{}'))
$$;

revoke all on function app.b5_account(uuid, text), app.b5_code_account(uuid, text, text, text), app.b5_category(text),
  app.b5_category_account(uuid, text), app.b5_bank_key(uuid, uuid), app.b5_pot_account(uuid, text, uuid, boolean),
  app.b5_pot_label(uuid, text, uuid), app.books_pending_expense(uuid, date), app.books_post_expense(uuid, text),
  app.books_pending_money_move(uuid, date), app.books_post_money_move(uuid, text), app.b5_book_lines(uuid, uuid, date),
  app.b5_bank_position(uuid, uuid, date), app.b5_check_rows(uuid, date), app.b5_bank_keys(uuid),
  app.books_shift_moved(uuid, text, date), app.books_shift_end(uuid, text), app.books_after_sen(uuid, text), app.books_after(uuid, text, bigint, date), app.books_cash_before(uuid, date),
  app.books_shift_gaps(uuid, text), app.books_gap_booked(uuid, text, text),
  app.books_opening_cash(uuid), app.books_start_drawers(uuid, date), app.books_prestart_after(uuid, date, date), app.books_gap_account(uuid, uuid, timestamptz), app.books_suggest_cash(uuid), app.books_pending_shift_gap(uuid, date),
  app.books_post_shift_gap(uuid, text), app.books_pending_drawer_redo(uuid, date), app.books_post_drawer_redo(uuid, text)
  from public, anon, authenticated;

select app.patch_function_text('app.books_check(uuid,date,date)'::regprocedure,
  $find$  select coalesce(sum((select count(*) from app.books_pending($find$,
  $new$  v_rows := v_rows || app.b5_check_rows(p_shop, p_to);

  select coalesce(sum((select count(*) from app.books_pending($new$);

-- The overview's "Cash" takes in petty cash, and "Bank" every bank account.
select app.patch_function_text('app.books_status(uuid)'::regprocedure,
  $find$app.books_balance(p_shop, array['cash'], null)$find$, $new$app.books_balance(p_shop, array['cash', 'petty_cash'], null)$new$);
select app.patch_function_text('app.books_status(uuid)'::regprocedure,
  $find$app.books_balance(p_shop, array['bank'], null)$find$, $new$app.books_balance(p_shop, app.b5_bank_keys(p_shop), null)$new$);

-- Moving a Solo shop to a server.
insert into app.import_tables (ord, tbl, cols, mapped, users, images) values
  -- Before the supplier and customer payments (100 and 200 up), which name an account.
  (99, 'bank_accounts', '{id,request_id,name,bank_name,last4,ledger_key,active,created_at}', '{id,request_id}', '{}', '{}'),
  (301, 'expense_recurring', '{id,request_id,category,amount_sen,day_of_month,paid_from,bank_account_id,payee,note,from_month,active,created_at}', '{id,request_id,bank_account_id}', '{}', '{}'),
  (302, 'recurring_skips', '{id,expense_recurring_id,month,at}', '{id,expense_recurring_id}', '{}', '{}'),
  (303, 'expenses', '{id,request_id,expense_date,amount_sen,category,paid_from,bank_account_id,after_shift_id,event_id,expense_recurring_id,recurring_month,payee,note,photo_id,created_at,created_by,created_by_label,cancelled_at,cancelled_by_user,cancelled_by_label,cancel_reason}',
     '{id,request_id,bank_account_id,after_shift_id,event_id,expense_recurring_id,photo_id}', '{created_by,cancelled_by_user}', '{}'),
  (304, 'money_moves', '{id,request_id,move_date,from_pot,from_bank_account_id,to_pot,to_bank_account_id,amount_sen,fee_sen,note,after_shift_id,created_at,created_by,created_by_label,cancelled_at,cancelled_by_user,cancelled_by_label,cancel_reason}',
     '{id,request_id,from_bank_account_id,to_bank_account_id,after_shift_id}', '{created_by,cancelled_by_user}', '{}'),
  (308, 'books_links', '{id,record_kind,record_id,item_kind,is_out,movement_id,shift_id,sen,at}', '{id,record_id,movement_id,shift_id}', '{}', '{}'),
  (305, 'bank_lines', '{id,bank_account_id,batch_id,line_date,description,amount_sen,balance_sen,fingerprint,imported_at,removed_at}', '{id,bank_account_id,batch_id}', '{}', '{}'),
  (306, 'bank_matches', '{id,bank_line_id,journal_line_id,at,by_user,removed_at}', '{id,bank_line_id,journal_line_id}', '{by_user}', '{}'),
  (307, 'bank_statement_balances', '{id,request_id,bank_account_id,statement_date,balance_sen,seq,at,by_user,by_label}', '{id,request_id,bank_account_id}', '{by_user}', '{}');

select app.apply_permission_gates();
