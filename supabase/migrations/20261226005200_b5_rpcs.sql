-- Bank, cash and expenses, part 3: the two calls of the back office. bo_money only reads (a lapsed shop may still read and
-- export), bo_money_write changes things. Both need the `bookkeeping` permission. A repeated request (double tap, bad
-- connection) is recognised by its request_id and changes nothing the second time.

create function app.b5_text(p jsonb, p_key text, p_max integer) returns text
language plpgsql immutable set search_path = pg_catalog
as $$
declare
  v text;
begin
  if coalesce(jsonb_typeof(p -> p_key), 'null') = 'null' then
    return '';
  end if;
  if jsonb_typeof(p -> p_key) <> 'string' then
    raise exception 'rejected: bad payload';
  end if;
  v := btrim(regexp_replace(p ->> p_key, '[[:cntrl:]]+', ' ', 'g'));
  if char_length(v) > p_max then
    raise exception 'rejected: % can be at most % letters', p_key, p_max;
  end if;
  return v;
end
$$;

create function app.b5_positive(p jsonb, p_key text) returns bigint
language plpgsql immutable set search_path = pg_catalog, public, pg_temp
as $$
declare
  v bigint := app.books_amount(p, p_key);
begin
  if v <= 0 then
    raise exception 'rejected: enter an amount more than zero';
  end if;
  return v;
end
$$;

-- A day that has happened.
create function app.b5_past_date(p jsonb, p_key text) returns date
language plpgsql stable set search_path = pg_catalog, public, pg_temp
as $$
declare
  d date := app.books_date(p, p_key);
begin
  if d > app.books_day(now()) then
    raise exception 'rejected: the date cannot be in the future';
  end if;
  return d;
end
$$;

create function app.b5_bank(p_shop uuid, p jsonb, p_key text) returns uuid
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v uuid := app.po_uuid(p, p_key);
begin
  if v is not null and not exists (select 1 from bank_accounts where shop_id = p_shop and id = v) then
    raise exception 'rejected: no such bank account';
  end if;
  return v;
end
$$;

-- The account a new supplier payment or customer payment goes through; null is the first.
create function app.b5_active_bank(p_shop uuid, p jsonb, p_key text) returns uuid
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v uuid := app.b5_bank(p_shop, p, p_key);
begin
  if exists (select 1 from bank_accounts where shop_id = p_shop and id = v and not active) then
    raise exception 'rejected: that bank account is switched off';
  end if;
  return v;
end
$$;

-- The cash put into or taken out of the drawer. A till record that history clean-up deleted is read from the books.
create function app.b5_movements(p_shop uuid) returns table (id text, kind text, sen bigint, day date, reason text, staff text)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select m.id, m.kind, m.sen::bigint, app.books_day(m.created_at), m.reason,
         coalesce((select s.name from staff s where s.shop_id = p_shop and s.id = m.staff_id), '')
    from cash_movements m where m.shop_id = p_shop
  union all
  select e.source_id, case when l.debit_sen > 0 then 'cash_in' else 'cash_out' end, greatest(l.debit_sen, l.credit_sen), e.source_date,
         regexp_replace(e.memo, '^Cash (in|out): ', ''), ''
    from journal_entries e
    join journal_lines l on l.shop_id = p_shop and l.entry_id = e.id
    join books_accounts a on a.shop_id = p_shop and a.id = l.account_id and a.system_key = 'cash'
   where e.shop_id = p_shop and e.source_type = 'cash'
     and not exists (select 1 from cash_movements m where m.shop_id = p_shop and m.id = e.source_id)
$$;

-- ---------------------------------------------------------------------------
-- "Drawer money to explain". Only a list: nothing is booked from a link between a record and what the till saw.
-- ---------------------------------------------------------------------------
-- The back-office records that moved drawer money the till should have seen: sen is into the drawer (+) or out of it (-).
-- One entered as taken or put in after a shift's closing is not one of them: it says itself what it was.
create function app.books_records(p_shop uuid) returns table (kind text, id uuid, day date, sen bigint, what text, at timestamptz)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select 'expense', x.id, x.expense_date, -x.amount_sen::bigint,
         coalesce((select c.label from app.b5_category(x.category) c), x.category) || case when x.payee <> '' then ' - ' || x.payee else '' end,
         x.created_at
    from expenses x where x.shop_id = p_shop and x.cancelled_at is null and x.paid_from = 'drawer' and x.after_shift_id is null
  union all
  -- Carried from one drawer after closing into the one in use: it is the second that the till saw.
  select 'money_move', v.id, v.move_date,
         case when v.to_pot = 'cash' then (v.amount_sen - v.fee_sen)::bigint else -v.amount_sen::bigint end,
         case when v.from_pot = 'cash' and v.to_pot = 'cash' then 'Carried from another outlet'
              when v.to_pot = 'cash' then 'From ' || app.b5_pot_label(p_shop, v.from_pot, v.from_bank_account_id)
              else 'To ' || app.b5_pot_label(p_shop, v.to_pot, v.to_bank_account_id) end, v.created_at
    from money_moves v where v.shop_id = p_shop and v.cancelled_at is null and 'cash' in (v.from_pot, v.to_pot)
     and (v.after_shift_id is null or v.from_pot = v.to_pot)
  union all
  select 'ap_payment', p.id, p.pay_date, -p.total_sen::bigint,
         'Paid ' || coalesce((select name from suppliers where shop_id = p_shop and id = p.supplier_id), 'a supplier'), p.created_at
    from ap_payments p where p.shop_id = p_shop and p.status = 'done' and p.method = 'cash_drawer' and p.after_shift_id is null
  union all
  select 'ar_receipt', c.id, c.receipt_date, c.amount_sen::bigint,
         'Paid by ' || coalesce((select name from ar_customers where shop_id = p_shop and id = c.ar_customer_id), 'a customer'), c.created_at
    from ar_receipts c where c.shop_id = p_shop and c.method = 'cash' and not c.kept_apart and c.after_shift_id is null
     and (c.cancelled_date is null or c.handed_back)
  union all
  select 'ar_handback', c.id, c.cancelled_date, -c.amount_sen::bigint,
         'Given back to ' || coalesce((select name from ar_customers where shop_id = p_shop and id = c.ar_customer_id), 'a customer'), c.created_at
    from ar_receipts c where c.shop_id = p_shop and c.method = 'cash' and not c.kept_apart and c.handed_back
  union all
  select 'asset', a.id, a.bought_date, -a.cost_sen::bigint, 'Bought: ' || a.name, a.created_at
    from fixed_assets a where a.shop_id = p_shop and a.cancelled_at is null and a.paid_from = 'cash' and a.after_shift_id is null
  union all
  select 'asset_sale', a.id, a.disposed_date, a.proceeds_sen::bigint, 'Sold: ' || a.name, a.created_at
    from fixed_assets a where a.shop_id = p_shop and a.cancelled_at is null and a.proceeds_to = 'cash' and a.proceeds_after_shift_id is null
$$;

-- Everything the till saw that a record can be: cash in and out, counts, and a drawer that changed between two shifts.
create function app.books_till_items(p_shop uuid)
returns table (kind text, id text, day date, sen bigint, reason text, staff text, is_first boolean)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select 'cash', m.id, m.day, case m.kind when 'cash_in' then m.sen else -m.sen end, m.reason, m.staff, false
    from app.b5_movements(p_shop) m
  union all
  select 'count', s.id, app.books_day(s.closed_at), (s.counted_cash_sen - s.expected_cash_sen)::bigint, '',
         coalesce((select f.name from staff f where f.shop_id = p_shop and f.id = s.closed_by), ''), false
    from shifts s where s.shop_id = p_shop and s.closed_at is not null
  union all
  -- A first float that differs from the typed opening cash is not drawer money to explain.
  select 'gap', g.shift_id, g.day, g.sen, '', '', g.is_first from app.books_shift_gaps(p_shop) g where g.other = 'drawer_open'
$$;

-- The links that still say something: the record is there, and the till record has not turned the other way (or to nothing).
create function app.books_live_links(p_shop uuid)
returns table (id uuid, record_kind text, record_id uuid, item_kind text, item_id text, sen bigint, at timestamptz)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  with items as materialized (select * from app.books_till_items(p_shop)),
  records as materialized (select kind, id from app.books_records(p_shop))
  select l.id, l.record_kind, l.record_id, l.item_kind, coalesce(l.movement_id, l.shift_id), l.sen::bigint, l.at
    from books_links l
   where l.shop_id = p_shop
     and (l.record_kind = 'left' or exists (select 1 from records r where r.kind = l.record_kind and r.id = l.record_id))
     and not exists (select 1 from items i where i.kind = l.item_kind and i.id = coalesce(l.movement_id, l.shift_id)
                       and (coalesce(i.sen, 0) = 0 or (i.sen < 0) <> l.is_out))
$$;

-- What of the till records may need explaining: open_sen is what no record has named yet.
create function app.books_items(p_shop uuid)
returns table (kind text, id text, day date, sen bigint, open_sen bigint, reason text, staff text, is_first boolean)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  with live as materialized (select item_kind, item_id, sum(sen)::bigint as sen from app.books_live_links(p_shop) group by 1, 2)
  select i.kind, i.id, i.day, i.sen, greatest(abs(i.sen) - coalesce(k.sen, 0), 0)::bigint, i.reason, i.staff, i.is_first
    from app.books_till_items(p_shop) i left join live k on k.item_kind = i.kind and k.item_id = i.id
   where coalesce(i.sen, 0) <> 0
$$;

-- Says that a record was (part of) a till record. Takes what both still have left; with nothing left the record simply stays
-- on its own, so a record is never refused for want of one. p_kind 'left': nobody knows what the till record was.
create function app.books_link(p_shop uuid, p_kind text, p_record uuid, p_link jsonb) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  i record;
  r record;
  v_sen bigint;
begin
  if p_link is null or jsonb_typeof(p_link) = 'null' then
    return;
  end if;
  if jsonb_typeof(p_link) <> 'object' then
    raise exception 'rejected: bad payload';
  end if;
  perform app.books_lock(p_shop);
  select * into i from app.books_items(p_shop) x where x.kind = p_link ->> 'kind' and x.id = p_link ->> 'id';
  if not found then
    raise exception 'rejected: that till record is not there';
  end if;
  v_sen := i.open_sen;
  if p_kind <> 'left' then
    select * into r from app.books_records(p_shop) x where x.kind = p_kind and x.id = p_record;
    if not found then
      raise exception 'rejected: that record did not go through the drawer';
    end if;
    if sign(r.sen) <> sign(i.sen) then
      raise exception 'rejected: that was cash % the drawer', case when i.sen > 0 then 'put into' else 'taken out of' end;
    end if;
    v_sen := least(v_sen, abs(r.sen) - coalesce((select sum(l.sen) from app.books_live_links(p_shop) l
        where l.record_kind = p_kind and l.record_id = p_record), 0))::bigint;
  end if;
  if v_sen > 0 then
    insert into books_links (shop_id, record_kind, record_id, item_kind, is_out, movement_id, shift_id, sen)
    values (p_shop, p_kind, p_record, i.kind, i.sen < 0, case when i.kind = 'cash' then i.id end, case when i.kind <> 'cash' then i.id end, v_sen);
  end if;
end
$$;

-- Matches a statement line to lines of the books of the same bank account that add up to it.
create function app.b5_match(p_shop uuid, p_line uuid, p_journal uuid[]) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  s bank_lines;
  v_n integer;
  v_sum numeric;
begin
  select * into s from bank_lines where shop_id = p_shop and id = p_line and removed_at is null;
  if not found then
    raise exception 'rejected: no such statement line';
  end if;
  if exists (select 1 from bank_matches where shop_id = p_shop and bank_line_id = p_line and removed_at is null) then
    raise exception 'rejected: that statement line is already matched';
  end if;
  select count(*), coalesce(sum(k.sen), 0) into v_n, v_sum
    from app.b5_book_lines(p_shop, s.bank_account_id, date '2100-01-01') k
   where k.id = any (p_journal)
     and not exists (select 1 from bank_matches m where m.shop_id = p_shop and m.journal_line_id = k.id and m.removed_at is null);
  if v_n = 0 or v_n <> cardinality(p_journal) then
    raise exception 'rejected: choose entries of this bank account that are not matched yet';
  end if;
  if v_sum <> s.amount_sen then
    raise exception 'rejected: the amounts do not add up to the statement line';
  end if;
  insert into bank_matches (shop_id, bank_line_id, journal_line_id, by_user)
  select p_shop, p_line, x, auth.uid() from unnest(p_journal) x;
end
$$;

-- For "record it from the statement": books the new document and matches it to the statement line.
create function app.b5_match_new(p_shop uuid, p_line bank_lines, p_type text, p_id uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v uuid;
begin
  if not app.books_on(p_shop) then
    raise exception 'rejected: switch bookkeeping on first';
  end if;
  perform app.books_try_post(p_shop, p_type, p_id::text);
  select l.id into v from journal_entries e
    join journal_lines l on l.shop_id = p_shop and l.entry_id = e.id
    join books_accounts a on a.shop_id = p_shop and a.id = l.account_id and a.system_key = app.b5_bank_key(p_shop, p_line.bank_account_id)
   where e.shop_id = p_shop and e.source_type = p_type and e.source_id = p_id::text;
  if v is null then
    raise exception 'rejected: it could not be written in the books';
  end if;
  perform app.b5_match(p_shop, p_line.id, array[v]);
end
$$;

create function app.b5_statement_line(p_shop uuid, p jsonb) returns bank_lines
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  s bank_lines;
  v uuid := app.po_uuid(p, 'bank_line_id');
begin
  if v is null then
    return null;
  end if;
  select * into s from bank_lines where shop_id = p_shop and id = v and removed_at is null;
  if not found then
    raise exception 'rejected: no such statement line';
  end if;
  return s;
end
$$;

-- For the supplier payment screen (bo_ap_write): the statement line it records, if any, and matching the payment to it.
create function app.b5_paying_line(p_shop uuid, p jsonb) returns setof bank_lines
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  return next app.b5_statement_line(p_shop, p);
end
$$;

create function app.b5_match_paid(p_shop uuid, p_line uuid, p_type text, p_id uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  s bank_lines;
begin
  select * into s from bank_lines where shop_id = p_shop and id = p_line and removed_at is null;
  perform app.b5_match_new(p_shop, s, p_type, p_id);
end
$$;

create function app.b5_add_expense(p_shop uuid, p jsonb) returns uuid
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_req text := app.b5_text(p, 'request_id', 80);
  v_id uuid;
  v_date date;
  v_sen bigint;
  v_cat text;
  v_from text;
  v_bank uuid;
  v_after text;
  v_event text;
  v_rec uuid;
  v_month date;
  s bank_lines;
begin
  if v_req = '' then
    raise exception 'rejected: bad payload';
  end if;
  select id into v_id from expenses where shop_id = p_shop and request_id = v_req;
  if found then
    return v_id;
  end if;
  v_cat := p ->> 'category';
  if not exists (select 1 from app.b5_category(v_cat)) then
    raise exception 'rejected: choose what it was for';
  end if;
  v_from := p ->> 'paid_from';
  if v_from is null or v_from not in ('drawer', 'petty', 'bank', 'own') then
    raise exception 'rejected: choose how it was paid';
  end if;
  if v_from = 'own' then
    perform app.books_equity_gate(p_shop);
  end if;
  v_sen := app.b5_positive(p, 'amount_sen');
  v_date := app.b5_past_date(p, 'date');
  if v_from = 'bank' then
    v_bank := app.b5_bank(p_shop, p, 'bank_account_id');
  end if;
  s := app.b5_statement_line(p_shop, p);
  if s.id is not null then
    if s.amount_sen <> -v_sen then
      raise exception 'rejected: the amount must be the same as on the statement';
    end if;
    v_from := 'bank';
    v_bank := s.bank_account_id;
    v_date := s.line_date;
  end if;
  v_after := nullif(app.b5_text(p, 'after_shift_id', 100), '');
  if v_after is not null then
    if v_from <> 'drawer' then
      raise exception 'rejected: bad payload';
    end if;
    if v_date < app.books_after(p_shop, v_after, v_sen, v_date) then
      raise exception 'rejected: the date is before that shift closed';
    end if;
  end if;
  v_event := nullif(app.b5_text(p, 'event_id', 64), '');
  if v_event is not null and not exists (select 1 from events where shop_id = p_shop and id = v_event) then
    raise exception 'rejected: unknown event';
  end if;
  v_rec := app.po_uuid(p, 'expense_recurring_id');
  if v_rec is not null then
    v_month := app.books_date(p, 'recurring_month');
    if extract(day from v_month) <> 1 or v_month > date_trunc('month', app.books_day(now()))::date then
      raise exception 'rejected: bad month';
    end if;
    if not exists (select 1 from expense_recurring where shop_id = p_shop and id = v_rec) then
      raise exception 'rejected: no such monthly expense';
    end if;
    if exists (select 1 from expenses where shop_id = p_shop and expense_recurring_id = v_rec and recurring_month = v_month
                and cancelled_at is null) then
      raise exception 'rejected: that month is already recorded';
    end if;
  end if;
  insert into expenses (shop_id, request_id, expense_date, amount_sen, category, paid_from, bank_account_id, after_shift_id,
                        event_id, expense_recurring_id, recurring_month, payee, note, created_by, created_by_label)
  values (p_shop, v_req, v_date, v_sen, v_cat, v_from, v_bank, v_after, v_event, v_rec, v_month, app.b5_text(p, 'payee', 80),
          app.b5_text(p, 'note', 300), auth.uid(), app.user_label())
  returning id into v_id;
  if v_after is null then
    perform app.books_link(p_shop, 'expense', v_id, p -> 'link');
  end if;
  perform app.audit_write(p_shop, 'books.expense_add', 'expense', v_id::text, null,
    jsonb_build_object('date', v_date, 'sen', v_sen, 'category', v_cat, 'paid_from', v_from));
  if s.id is not null then
    perform app.b5_match_new(p_shop, s, 'expense', v_id);
  else
    perform app.books_try_post(p_shop, 'expense', v_id::text);
  end if;
  return v_id;
end
$$;

create function app.b5_add_move(p_shop uuid, p jsonb) returns uuid
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_req text := app.b5_text(p, 'request_id', 80);
  v_id uuid;
  v_date date;
  v_sen bigint;
  v_fee bigint;
  v_from text := p ->> 'from';
  v_to text := p ->> 'to';
  v_from_bank uuid;
  v_to_bank uuid;
  v_after text := nullif(app.b5_text(p, 'after_shift_id', 100), '');
  s bank_lines;
begin
  if v_req = '' then
    raise exception 'rejected: bad payload';
  end if;
  select id into v_id from money_moves where shop_id = p_shop and request_id = v_req;
  if found then
    return v_id;
  end if;
  -- There is one way to pay a supplier: against the bill, so what is owed goes down with it.
  if v_to = 'payables' then
    raise exception 'rejected: pay a supplier on the Pay suppliers screen, so the bill is marked paid';
  end if;
  if v_from is null or v_from not in ('cash', 'petty', 'bank', 'owner', 'card_clearing', 'ewallet_clearing',
                                      'other_clearing', 'other_income', 'opening')
     or v_to is null or v_to not in ('cash', 'petty', 'bank', 'owner', 'opening') then
    raise exception 'rejected: choose where the money went';
  end if;
  -- Capital, drawings and opening balances are the owner's or the accountant's.
  if v_from in ('owner', 'opening') or v_to in ('owner', 'opening') then
    perform app.books_equity_gate(p_shop);
  end if;
  v_sen := app.b5_positive(p, 'amount_sen');
  v_fee := app.books_amount(p, 'fee_sen');
  v_date := app.b5_past_date(p, 'date');
  if v_from = 'bank' then
    v_from_bank := app.b5_bank(p_shop, p, 'from_bank_account_id');
  end if;
  if v_to = 'bank' then
    v_to_bank := app.b5_bank(p_shop, p, 'to_bank_account_id');
  end if;
  s := app.b5_statement_line(p_shop, p);
  if s.id is not null then
    if s.amount_sen > 0 and v_to = 'bank' and v_sen - v_fee = s.amount_sen then
      v_to_bank := s.bank_account_id;
    elsif s.amount_sen < 0 and v_from = 'bank' and v_sen = -s.amount_sen and v_fee = 0 then
      v_from_bank := s.bank_account_id;
    else
      raise exception 'rejected: the amount must be the same as on the statement';
    end if;
    v_date := s.line_date;
  end if;
  if v_fee > 0 and not (v_from in ('card_clearing', 'ewallet_clearing', 'other_clearing') and v_to = 'bank') then
    raise exception 'rejected: a fee is taken off only when card or e-wallet money reaches the bank';
  end if;
  if v_fee >= v_sen then
    raise exception 'rejected: the fee must be less than the amount';
  end if;
  if v_from in ('card_clearing', 'ewallet_clearing', 'other_clearing') and v_to <> 'bank' then
    raise exception 'rejected: card and e-wallet money goes to the bank';
  end if;
  -- From one outlet's drawer after closing into the drawer in use: the one move from a place to itself.
  if v_from = v_to and not (v_from = 'cash' and v_after is not null)
     and (v_from <> 'bank' or app.b5_bank_key(p_shop, v_from_bank) = app.b5_bank_key(p_shop, v_to_bank)) then
    raise exception 'rejected: the money has to go somewhere else';
  end if;
  if v_after is not null then
    if 'cash' not in (v_from, v_to) then
      raise exception 'rejected: bad payload';
    end if;
    if v_date < app.books_after(p_shop, v_after, case when v_from = 'cash' then v_sen else v_fee - v_sen end, v_date) then
      raise exception 'rejected: the date is before that shift closed';
    end if;
  end if;
  -- Into the drawer it is only money that was from before the books started, on its own day.
  if v_from = 'opening' and v_to <> 'cash' then
    -- A balance held on the books' first day. The first bank account's is part of the opening balances screen.
    select start_date into v_date from books_settings where shop_id = p_shop;
    if v_date is null then
      raise exception 'rejected: switch bookkeeping on first';
    end if;
    if not (v_to = 'petty' or (v_to = 'bank' and app.b5_bank_key(p_shop, v_to_bank) <> 'bank')) then
      raise exception 'rejected: enter that in the opening balances';
    end if;
    if exists (select 1 from money_moves where shop_id = p_shop and from_pot = 'opening' and to_pot = v_to
                and to_bank_account_id is not distinct from v_to_bank and cancelled_at is null) then
      raise exception 'rejected: a starting balance is already entered; cancel it first';
    end if;
  end if;
  insert into money_moves (shop_id, request_id, move_date, from_pot, from_bank_account_id, to_pot, to_bank_account_id, amount_sen,
                           fee_sen, note, after_shift_id, created_by, created_by_label)
  values (p_shop, v_req, v_date, v_from, v_from_bank, v_to, v_to_bank, v_sen, v_fee, app.b5_text(p, 'note', 300), v_after,
          auth.uid(), app.user_label())
  returning id into v_id;
  if v_after is null or v_from = v_to then
    perform app.books_link(p_shop, 'money_move', v_id, p -> 'link');
  end if;
  perform app.audit_write(p_shop, 'books.money_move', 'money_move', v_id::text, null,
    jsonb_build_object('date', v_date, 'sen', v_sen, 'fee_sen', v_fee, 'from', v_from, 'to', v_to));
  if s.id is not null then
    perform app.b5_match_new(p_shop, s, 'money_move', v_id);
  else
    perform app.books_try_post(p_shop, 'money_move', v_id::text);
  end if;
  return v_id;
end
$$;

-- Takes a document's entry back and frees any statement line matched to it.
create function app.b5_undo(p_shop uuid, p_type text, p_id uuid, p_reason text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  update bank_matches m set removed_at = now()
   where m.shop_id = p_shop and m.removed_at is null and m.journal_line_id in (
     select l.id from journal_entries e join journal_lines l on l.shop_id = p_shop and l.entry_id = e.id
      where e.shop_id = p_shop and e.source_type = p_type and e.source_id = p_id::text);
  perform app.books_reverse_source(p_shop, p_type, p_id::text, p_reason);
end
$$;

create function app.b5_cancel_move(p_shop uuid, p_id uuid, p_reason text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  update money_moves set cancelled_at = now(), cancelled_by_user = auth.uid(), cancelled_by_label = app.user_label(),
         cancel_reason = p_reason
   where shop_id = p_shop and id = p_id and cancelled_at is null;
  if not found then
    return;
  end if;
  perform app.b5_undo(p_shop, 'money_move', p_id, 'Cancelled: ' || p_reason);
  perform app.audit_write(p_shop, 'books.money_cancel', 'money_move', p_id::text, null, jsonb_build_object('reason', p_reason));
end
$$;

create function app.b5_cancel_expense(p_shop uuid, p_id uuid, p_reason text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  update expenses set cancelled_at = now(), cancelled_by_user = auth.uid(), cancelled_by_label = app.user_label(),
         cancel_reason = p_reason
   where shop_id = p_shop and id = p_id and cancelled_at is null;
  if not found then
    return;
  end if;
  perform app.b5_undo(p_shop, 'expense', p_id, 'Cancelled: ' || p_reason);
  perform app.audit_write(p_shop, 'books.expense_cancel', 'expense', p_id::text, null, jsonb_build_object('reason', p_reason));
end
$$;

create function app.b5_import_statement(p_shop uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_bank uuid := app.b5_bank(p_shop, p, 'bank_account_id');
  v_start date := (select start_date from books_settings where shop_id = p_shop);
  v_today date := app.books_day(now());
  v_batch uuid := gen_random_uuid();
  v_rows jsonb := '[]';
  r jsonb;
  d date;
  v_sen numeric;
  v_balance numeric;
  v_early integer := 0;
  v_added integer;
begin
  if v_bank is null then
    raise exception 'rejected: choose the bank account';
  end if;
  if jsonb_typeof(p -> 'rows') is distinct from 'array' or jsonb_array_length(p -> 'rows') not between 1 and 5000 then
    raise exception 'rejected: a statement has 1 to 5000 lines';
  end if;
  if (select count(*) from bank_lines where shop_id = p_shop) > 200000 then
    raise exception 'rejected: there are too many statement lines';
  end if;
  for r in select value from jsonb_array_elements(p -> 'rows') loop
    if jsonb_typeof(r) <> 'object' or not coalesce(is_int(r -> 'amount_sen'), false) then
      raise exception 'rejected: bad statement line';
    end if;
    d := app.books_date(r, 'date');
    v_sen := (r ->> 'amount_sen')::numeric;
    v_balance := null;
    if coalesce(jsonb_typeof(r -> 'balance_sen'), 'null') <> 'null' then
      if not is_int(r -> 'balance_sen') then
        raise exception 'rejected: bad statement line';
      end if;
      v_balance := (r ->> 'balance_sen')::numeric;
    end if;
    if d > v_today + 1 or v_sen = 0 or abs(v_sen) > app.books_max_sen() or abs(coalesce(v_balance, 0)) > app.books_max_sen() then
      raise exception 'rejected: bad statement line';
    end if;
    -- What happened before the books started is in the opening balances.
    if d < v_start then
      v_early := v_early + 1;
      continue;
    end if;
    v_rows := v_rows || jsonb_build_object('date', d, 'text', app.b5_text(r, 'description', 200), 'sen', v_sen, 'balance', v_balance);
  end loop;
  -- Identical lines in one file are told apart by their order, so the same file again matches them all.
  insert into bank_lines (shop_id, bank_account_id, batch_id, line_date, description, amount_sen, balance_sen, fingerprint)
  select p_shop, v_bank, v_batch, x.d, x.t, x.sen, x.balance,
         md5(x.d || '|' || x.sen || '|' || lower(regexp_replace(x.t, '\s+', ' ', 'g')) || '|'
             || row_number() over (partition by x.d, x.sen, lower(regexp_replace(x.t, '\s+', ' ', 'g')) order by x.i))
    from (select (e.v ->> 'date')::date as d, e.v ->> 'text' as t, (e.v ->> 'sen')::bigint as sen,
                 (e.v ->> 'balance')::bigint as balance, e.i
            from jsonb_array_elements(v_rows) with ordinality e(v, i)) x
   order by x.i
  on conflict (shop_id, bank_account_id, fingerprint) where removed_at is null do nothing;
  get diagnostics v_added = row_count;
  perform app.audit_write(p_shop, 'books.statement_import', 'bank_account', v_bank::text, null,
    jsonb_build_object('added', v_added, 'batch', v_batch));
  return jsonb_build_object('added', v_added, 'already', jsonb_array_length(v_rows) - v_added, 'beforeStart', v_early);
end
$$;

-- The photo of an expense's receipt: kept with the bill photos under the same rules, set once and never changed.
create function app.b5_expense_photo(p_shop uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  x expenses;
  v jsonb;
begin
  select * into x from expenses where shop_id = p_shop and id = app.po_uuid(p, 'id') for update;
  if not found then
    raise exception 'rejected: no such expense';
  end if;
  if x.photo_id is not null then
    -- Sent again (no answer the first time).
    if exists (select 1 from ap_photos where shop_id = p_shop and id = x.photo_id and request_id = app.po_text(p, 'request_id', 80, true)) then
      return jsonb_build_object('status', 'ok', 'id', x.photo_id);
    end if;
    raise exception 'rejected: that expense already has its photo';
  end if;
  if x.cancelled_at is not null then
    raise exception 'rejected: that expense was cancelled';
  end if;
  if exists (select 1 from ap_photos where shop_id = p_shop and request_id = app.po_text(p, 'request_id', 80, true)) then
    raise exception 'rejected: request id reused';
  end if;
  v := app.ap_store_photo(p_shop, null, p, auth.uid(), null, app.user_label());
  if v ->> 'status' <> 'ok' then
    return v;
  end if;
  update expenses set photo_id = (v ->> 'id')::uuid where shop_id = p_shop and id = x.id;
  perform app.audit_write(p_shop, 'books.receipt_photo', 'expense', x.id::text, null, jsonb_build_object('quality', v -> 'quality'));
  return jsonb_build_object('status', 'ok', 'id', v -> 'id');
end
$$;

-- Free on the hosted service: an Event shop without the add-on records and cancels what an event cost and sees its profit.
create function app.event_costs_only(p_shop uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select not app.books_available(p_shop) and exists (select 1 from settings s where s.shop_id = p_shop and s.edition = 'event')
$$;
revoke all on function app.event_costs_only(uuid) from public, anon, authenticated;

create function public.bo_money_write(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_json_checked boolean := app.check_json(p);
  v_shop uuid := app.active_shop_id();
  v_op text;
  v_id uuid;
  v_req text;
  v_reason text;
  v_name text;
  v_bank_name text;
  v_last4 text;
  v_key text;
  v_date date;
  v_sen bigint;
  v_n integer;
  v_cat text;
  v_from text;
  v_day integer;
  v_bank uuid;
  v_ids uuid[];
  l jsonb;
begin
  perform require_owner();
  perform app.assert_bo_permission('bookkeeping');
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  v_op := p ->> 'op';
  if v_op is null or v_op not in ('expense_add', 'expense_cancel', 'recurring_save', 'recurring_stop', 'recurring_skip', 'move_add',
       'move_cancel', 'expense_photo', 'bank_add', 'bank_edit', 'statement_import', 'statement_remove', 'statement_balance', 'match', 'unmatch',
       'link', 'unlink') then
    raise exception 'rejected: bad payload';
  end if;
  perform app.assert_shop_writable(v_shop);
  if not app.books_available(v_shop) then
    -- Only the two things below, and nothing that reaches a bank account, a statement or a monthly expense. An event cost
    -- paid from the drawer is saved like any other.
    if not app.event_costs_only(v_shop) then
      raise exception 'rejected: bookkeeping is not part of this shop''s plan';
    end if;
    if v_op = 'expense_add' and coalesce(p ->> 'event_id', '') <> ''
       and coalesce(p ->> 'bank_line_id', '') = '' and coalesce(p ->> 'bank_account_id', '') = ''
       and coalesce(p ->> 'expense_recurring_id', '') = '' then
      null;
    elsif v_op <> 'expense_cancel' or not exists (select 1 from expenses
        where shop_id = v_shop and id = app.po_uuid(p, 'id') and event_id is not null) then
      raise exception 'rejected: bookkeeping is not part of this shop''s plan';
    end if;
  end if;
  perform app.books_lock(v_shop);

  if v_op = 'expense_add' then
    return jsonb_build_object('id', app.b5_add_expense(v_shop, p));
  end if;
  if v_op = 'move_add' then
    return jsonb_build_object('id', app.b5_add_move(v_shop, p));
  end if;

  if v_op = 'expense_photo' then
    return app.b5_expense_photo(v_shop, p);
  end if;

  -- What a till record was, said afterwards. 'left': nobody knows.
  if v_op = 'link' then
    v_key := coalesce(p ->> 'record_kind', '');
    v_id := app.po_uuid(p, 'record_id');
    if (v_key = 'left') <> (v_id is null) or jsonb_typeof(p -> 'link') is distinct from 'object' then
      raise exception 'rejected: bad payload';
    end if;
    perform app.books_link(v_shop, v_key, v_id, p -> 'link');
    return jsonb_build_object('ok', true);
  end if;
  if v_op = 'unlink' then
    delete from books_links where shop_id = v_shop and id = app.po_uuid(p, 'id');
    return jsonb_build_object('ok', true);
  end if;

  if v_op in ('expense_cancel', 'move_cancel') then
    v_reason := app.b5_text(p, 'reason', 200);
    if v_reason = '' then
      raise exception 'rejected: say why';
    end if;
    v_id := app.po_uuid(p, 'id');
    if v_op = 'expense_cancel' then
      if not exists (select 1 from expenses where shop_id = v_shop and id = v_id) then
        raise exception 'rejected: no such expense';
      end if;
      if exists (select 1 from expenses where shop_id = v_shop and id = v_id and paid_from = 'own' and cancelled_at is null) then
        perform app.books_equity_gate(v_shop);
      end if;
      perform app.b5_cancel_expense(v_shop, v_id, v_reason);
    else
      if not exists (select 1 from money_moves where shop_id = v_shop and id = v_id) then
        raise exception 'rejected: no such record';
      end if;
      if exists (select 1 from money_moves where shop_id = v_shop and id = v_id and cancelled_at is null
                  and ((from_pot in ('owner', 'opening') or to_pot in ('owner', 'opening')))) then
        perform app.books_equity_gate(v_shop);
      end if;
      perform app.b5_cancel_move(v_shop, v_id, v_reason);
    end if;
    return jsonb_build_object('id', v_id);
  end if;

  if v_op = 'recurring_save' then
    v_req := app.b5_text(p, 'request_id', 80);
    v_cat := p ->> 'category';
    v_from := p ->> 'paid_from';
    if v_req = '' or v_from is null or v_from not in ('drawer', 'petty', 'bank', 'own') then
      raise exception 'rejected: bad payload';
    end if;
    if not exists (select 1 from app.b5_category(v_cat)) then
      raise exception 'rejected: choose what it is for';
    end if;
    select id into v_id from expense_recurring where shop_id = v_shop and request_id = v_req;
    if found then
      return jsonb_build_object('id', v_id);
    end if;
    v_sen := app.b5_positive(p, 'amount_sen');
    v_day := app.books_amount(p, 'day')::integer;
    if v_day not between 1 and 31 then
      raise exception 'rejected: the day is 1 to 31';
    end if;
    if (select count(*) from expense_recurring where shop_id = v_shop and active) >= 100 then
      raise exception 'rejected: at most 100 monthly expenses';
    end if;
    if v_from = 'bank' then
      v_bank := app.b5_bank(v_shop, p, 'bank_account_id');
    end if;
    insert into expense_recurring (shop_id, request_id, category, amount_sen, day_of_month, paid_from, bank_account_id, payee, note, from_month)
    values (v_shop, v_req, v_cat, v_sen, v_day, v_from, v_bank, app.b5_text(p, 'payee', 80), app.b5_text(p, 'note', 300),
            date_trunc('month', app.books_day(now()))::date)
    returning id into v_id;
    perform app.audit_write(v_shop, 'books.recurring_add', 'expense_recurring', v_id::text, null,
      jsonb_build_object('category', v_cat, 'sen', v_sen, 'day', v_day));
    return jsonb_build_object('id', v_id);
  end if;

  if v_op in ('recurring_stop', 'recurring_skip') then
    v_id := app.po_uuid(p, 'id');
    if not exists (select 1 from expense_recurring where shop_id = v_shop and id = v_id) then
      raise exception 'rejected: no such monthly expense';
    end if;
    if v_op = 'recurring_stop' then
      update expense_recurring set active = false where shop_id = v_shop and id = v_id;
    else
      v_date := app.books_date(p, 'month');
      if extract(day from v_date) <> 1 then
        raise exception 'rejected: bad month';
      end if;
      insert into recurring_skips (shop_id, expense_recurring_id, month) values (v_shop, v_id, v_date) on conflict do nothing;
    end if;
    perform app.audit_write(v_shop, 'books.' || v_op, 'expense_recurring', v_id::text, null, jsonb_build_object('month', p -> 'month'));
    return jsonb_build_object('id', v_id);
  end if;

  if v_op in ('bank_add', 'bank_edit') then
    v_name := app.b5_text(p, 'name', 60);
    if v_name = '' then
      raise exception 'rejected: give the account a name';
    end if;
    v_bank_name := app.b5_text(p, 'bank_name', 60);
    -- Only the last four digits are kept, whatever was typed.
    v_last4 := nullif(right(regexp_replace(app.b5_text(p, 'number', 40), '[^0-9]', '', 'g'), 4), '');
    if v_last4 is not null and length(v_last4) < 4 then
      raise exception 'rejected: give at least the last four digits of the account number';
    end if;
    if v_op = 'bank_add' then
      v_req := app.b5_text(p, 'request_id', 80);
      if v_req = '' then
        raise exception 'rejected: bad payload';
      end if;
      select id into v_id from bank_accounts where shop_id = v_shop and request_id = v_req;
      if found then
        return jsonb_build_object('id', v_id);
      end if;
      select count(*) into v_n from bank_accounts where shop_id = v_shop;
      if v_n >= 20 then
        raise exception 'rejected: at most 20 bank accounts';
      end if;
      v_key := case when v_n = 0 then 'bank' else 'bank_' || translate(v_n::text, '0123456789', 'abcdefghij') end;
      insert into bank_accounts (shop_id, request_id, name, bank_name, last4, ledger_key)
      values (v_shop, v_req, v_name, v_bank_name, v_last4, v_key) returning id into v_id;
    else
      v_id := app.b5_bank(v_shop, p, 'id');
      if v_id is null then
        raise exception 'rejected: no such bank account';
      end if;
      update bank_accounts set name = v_name, bank_name = v_bank_name, last4 = coalesce(v_last4, last4),
             active = coalesce(p -> 'active' <> 'false'::jsonb, true) where shop_id = v_shop and id = v_id;
    end if;
    perform app.audit_write(v_shop, 'books.' || v_op, 'bank_account', v_id::text, null, jsonb_build_object('name', v_name, 'last4', v_last4));
    return jsonb_build_object('id', v_id);
  end if;

  if v_op = 'statement_import' then
    return app.b5_import_statement(v_shop, p);
  end if;

  if v_op = 'statement_remove' then
    v_id := app.po_uuid(p, 'batch_id');
    if exists (select 1 from bank_lines s join bank_matches m on m.shop_id = v_shop and m.bank_line_id = s.id and m.removed_at is null
                where s.shop_id = v_shop and s.batch_id = v_id) then
      raise exception 'rejected: undo the matches of that upload first';
    end if;
    update bank_lines set removed_at = now() where shop_id = v_shop and batch_id = v_id and removed_at is null;
    get diagnostics v_n = row_count;
    if v_n > 0 then
      perform app.audit_write(v_shop, 'books.statement_remove', 'bank_statement', v_id::text, null, jsonb_build_object('lines', v_n));
    end if;
    return jsonb_build_object('removed', v_n);
  end if;

  if v_op = 'statement_balance' then
    v_req := app.b5_text(p, 'request_id', 80);
    v_bank := app.b5_bank(v_shop, p, 'bank_account_id');
    if v_req = '' or v_bank is null or not coalesce(is_int(p -> 'balance_sen'), false)
       or abs((p ->> 'balance_sen')::numeric) > app.books_max_sen() then
      raise exception 'rejected: bad payload';
    end if;
    select id into v_id from bank_statement_balances where shop_id = v_shop and request_id = v_req;
    if found then
      return jsonb_build_object('id', v_id);
    end if;
    v_date := app.b5_past_date(p, 'date');
    insert into bank_statement_balances (shop_id, request_id, bank_account_id, statement_date, balance_sen, seq, by_user, by_label)
    values (v_shop, v_req, v_bank, v_date, (p ->> 'balance_sen')::bigint,
            (select coalesce(max(seq), 0) + 1 from bank_statement_balances
              where shop_id = v_shop and bank_account_id = v_bank and statement_date = v_date),
            auth.uid(), app.user_label())
    returning id into v_id;
    perform app.audit_write(v_shop, 'books.statement_balance', 'bank_account', v_bank::text, null,
      jsonb_build_object('date', v_date, 'sen', p -> 'balance_sen'));
    return jsonb_build_object('id', v_id);
  end if;

  if v_op = 'match' then
    if jsonb_typeof(p -> 'pairs') is distinct from 'array' or jsonb_array_length(p -> 'pairs') not between 1 and 500 then
      raise exception 'rejected: bad payload';
    end if;
    v_n := 0;
    for l in select value from jsonb_array_elements(p -> 'pairs') loop
      v_id := app.po_uuid(l, 'bank_line_id');
      if jsonb_typeof(l -> 'journal_line_ids') is distinct from 'array'
         or jsonb_array_length(l -> 'journal_line_ids') not between 1 and 200 then
        raise exception 'rejected: bad payload';
      end if;
      select array_agg(distinct app.po_uuid(jsonb_build_object('x', e.v), 'x')) into v_ids
        from jsonb_array_elements(l -> 'journal_line_ids') e(v);
      -- Repeated (double tap): the same pairing is already there.
      if (select array_agg(journal_line_id order by journal_line_id) from bank_matches
           where shop_id = v_shop and bank_line_id = v_id and removed_at is null)
         = (select array_agg(x order by x) from unnest(v_ids) x) then
        continue;
      end if;
      perform app.b5_match(v_shop, v_id, v_ids);
      v_n := v_n + 1;
    end loop;
    perform app.audit_write(v_shop, 'books.bank_match', 'bank_match', v_id::text, null, jsonb_build_object('matched', v_n));
    return jsonb_build_object('matched', v_n);
  end if;

  -- unmatch
  v_id := app.po_uuid(p, 'bank_line_id');
  update bank_matches set removed_at = now() where shop_id = v_shop and bank_line_id = v_id and removed_at is null;
  if found then
    perform app.audit_write(v_shop, 'books.bank_unmatch', 'bank_match', v_id::text, null, null);
  end if;
  return jsonb_build_object('id', v_id);
end
$$;

-- ---------------------------------------------------------------------------
-- Reading
-- ---------------------------------------------------------------------------
create function app.b5_balance(p_shop uuid, p_key text) returns bigint
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select app.books_balance(p_shop, array[p_key], null)
$$;

create function app.b5_overview(p_shop uuid) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  st books_settings;
begin
  select * into st from books_settings where shop_id = p_shop;
  return jsonb_build_object('available', app.books_available(p_shop), 'setUp', st.shop_id is not null,
    'photoUsage', app.ap_photo_usage(p_shop), 'eventCostsOnly', app.event_costs_only(p_shop),
    'enabled', coalesce(st.enabled, false), 'today', app.books_day(now()), 'startDate', st.start_date,
    'canOwnerMoney', not app.books_available(p_shop) or app.books_is_accountant(p_shop), 'hasTill', app.books_till_day(p_shop) is not null,
    'banks', coalesce((select jsonb_agg(jsonb_build_object('id', b.id, 'name', b.name, 'bankName', b.bank_name, 'last4', b.last4,
        'main', b.ledger_key = 'bank', 'active', b.active,
        'balanceSen', case when st.shop_id is null then null else app.b5_balance(p_shop, b.ledger_key) end) order by b.created_at, b.id)
      from bank_accounts b where b.shop_id = p_shop), '[]'),
    'pots', case when st.shop_id is null then null else jsonb_build_object(
      'cashSen', app.b5_balance(p_shop, 'cash'), 'pettySen', app.b5_balance(p_shop, 'petty_cash'),
      'card_clearingSen', app.b5_balance(p_shop, 'card_clearing'), 'ewallet_clearingSen', app.b5_balance(p_shop, 'ewallet_clearing'),
      'other_clearingSen', app.b5_balance(p_shop, 'other_clearing'), 'unexplainedSen', app.b5_balance(p_shop, 'drawer_open'),
      'mainBankSen', app.b5_balance(p_shop, 'bank')) end);
end
$$;

create function app.b5_expense_rows(p_shop uuid, p_from date, p_to date, p_event text) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'date', x.expense_date, 'amountSen', x.amount_sen, 'category', x.category,
           'paidFrom', x.paid_from, 'bankName', (select name from bank_accounts where shop_id = p_shop and id = x.bank_account_id),
           'payee', x.payee, 'note', x.note, 'eventId', x.event_id, 'atTill', exists (select 1 from books_links l where l.shop_id = p_shop and l.record_kind = 'expense' and l.record_id = x.id),
           'by', x.created_by_label, 'cancelled', x.cancelled_at is not null, 'cancelReason', x.cancel_reason,
           -- Never shown as kept while its file has not arrived (the column comes with files in Storage).
           'photoId', (select o.id from ap_photos o where o.shop_id = p_shop and o.id = x.photo_id
                         and to_jsonb(o) ->> 'pending' is distinct from 'true')) order by x.expense_date desc, x.created_at desc), '[]')
    from (select * from expenses where shop_id = p_shop and (p_from is null or expense_date >= p_from)
             and (p_to is null or expense_date <= p_to) and (p_event is null or event_id = p_event)
           order by expense_date desc, created_at desc limit 1000) x
$$;

-- Monthly expenses, and those of this month and last month not yet recorded or skipped. Only suggested, never posted.
create function app.b5_recurring(p_shop uuid) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_today date := app.books_day(now());
  v_month date := date_trunc('month', app.books_day(now()))::date;
begin
  return jsonb_build_object(
    'rows', coalesce((select jsonb_agg(jsonb_build_object('id', r.id, 'category', r.category, 'amountSen', r.amount_sen,
        'day', r.day_of_month, 'paidFrom', r.paid_from, 'bankId', r.bank_account_id, 'payee', r.payee, 'note', r.note)
        order by r.day_of_month, r.created_at) from expense_recurring r where r.shop_id = p_shop and r.active), '[]'),
    'due', coalesce((select jsonb_agg(jsonb_build_object('id', r.id, 'month', m.month, 'category', r.category,
        'amountSen', r.amount_sen, 'paidFrom', r.paid_from, 'bankId', r.bank_account_id, 'payee', r.payee, 'note', r.note,
        'date', least(m.month + (r.day_of_month - 1), (m.month + interval '1 month')::date - 1, v_today))
        order by m.month, r.day_of_month)
      from expense_recurring r
      cross join (values ((v_month - interval '1 month')::date), (v_month)) as m (month)
     where r.shop_id = p_shop and r.active and r.from_month <= m.month
       and not exists (select 1 from expenses x where x.shop_id = p_shop and x.expense_recurring_id = r.id
                        and x.recurring_month = m.month and x.cancelled_at is null)
       and not exists (select 1 from recurring_skips k where k.shop_id = p_shop and k.expense_recurring_id = r.id and k.month = m.month)), '[]'));
end
$$;

create function app.b5_drawer(p_shop uuid) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  with start as (select coalesce((select start_date from books_settings where shop_id = p_shop), date '2000-01-01') as d),
  -- Nothing from before the books start: it is not in them.
  items as (select i.* from app.books_items(p_shop) i, start where i.day >= start.d and i.open_sen > 0),
  live as materialized (select * from app.books_live_links(p_shop))
  select jsonb_build_object(
    'startDate', (select start_date from books_settings where shop_id = p_shop),
    'hasTill', app.books_till_day(p_shop) is not null,
    'manyOutlets', (select count(*) > 1 from outlets where shop_id = p_shop),
    'unexplainedSen', app.books_balance(p_shop, array['drawer_open'], null),
    'count', (select count(*) from items),
    'items', coalesce((select jsonb_agg(jsonb_build_object('kind', i.kind, 'id', i.id, 'day', i.day, 'sen', i.sen, 'openSen', i.open_sen,
               'reason', i.reason, 'staff', i.staff,
               -- The books' first shift while another outlet may still have to open with the rest of the opening cash.
               'firstShift', i.is_first) order by i.day desc, i.kind, i.id)
      from (select * from items order by day desc, kind, id limit 100) i), '[]'),
    -- Records that went through the drawer with some of their amount naming no till record yet.
    'records', coalesce((select jsonb_agg(jsonb_build_object('kind', r.kind, 'id', r.id, 'day', r.day, 'sen', sign(r.sen) * r.free,
               'what', r.what) order by r.day desc, r.at desc)
      from (select r.*, abs(r.sen) - coalesce((select sum(l.sen) from live l where l.record_kind = r.kind and l.record_id = r.id), 0) as free
              from app.books_records(p_shop) r, start where r.day >= start.d
               and abs(r.sen) > coalesce((select sum(l.sen) from live l where l.record_kind = r.kind and l.record_id = r.id), 0)
             order by r.day desc, r.at desc limit 200) r), '[]'),
    'sorted', coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'day', s.day, 'sen', s.sen, 'what', s.what) order by s.at desc)
      from (select l.id, r.day, l.sen, coalesce(r.what, 'Left unexplained') as what, l.at
              from live l left join app.books_records(p_shop) r on r.kind = l.record_kind and r.id = l.record_id
             order by l.at desc limit 30) s), '[]'))
$$;

-- Closed shifts, for "taken (or put in) after closing": those of the last two months, and each outlet's last closing
-- however old. None from before the books started. leftSen is what can still be taken, suggestSen what of it the next shift
-- in that outlet did not start with (for banking). usual: a closing the money forms ask about, "before or after that
-- count?". While no shift is open anywhere, each outlet's last closing (none opened there since) that is within 7 days of
-- the shop's latest closing: the money could be from any of those drawers. An outlet stopped longer ago is left out.
create function app.b5_shifts(p_shop uuid) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  with lasts as (select distinct on (x.outlet_id) x.outlet_id, x.id, x.opened_at, x.closed_at
                   from shifts x where x.shop_id = p_shop and x.closed_at is not null
                  order by x.outlet_id, x.closed_at desc, x.id desc),
  usual as (
    select h.id from lasts h
     where h.closed_at >= (select max(closed_at) from lasts) - interval '7 days'
       and not exists (select 1 from shifts n where n.shop_id = p_shop and n.closed_at is null)
       and not exists (select 1 from shifts n where n.shop_id = p_shop and n.outlet_id = h.outlet_id
                        and (n.opened_at, n.id) > (h.opened_at, h.id)))
  select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'day', app.books_day(s.closed_at), 'countedSen', s.counted_cash_sen,
           'floatSen', s.opening_float_sen, 'leftSen', s.left_sen, 'usual', s.id in (select id from usual),
           'outlet', case when (select count(*) from outlets o where o.shop_id = p_shop) > 1
                          then (select o.name from outlets o where o.shop_id = p_shop and o.id = s.outlet_id) end,
           'suggestSen', greatest(s.left_sen - coalesce(s.next_float, s.opening_float_sen), 0)) order by s.closed_at desc, s.id), '[]')
    from (select h.*, greatest(app.books_shift_end(p_shop, h.id) - app.books_after_sen(p_shop, h.id), 0) as left_sen,
                 (select n.opening_float_sen from shifts n where n.shop_id = p_shop and n.outlet_id = h.outlet_id and n.id <> h.id
                    and n.opened_at >= h.closed_at order by n.opened_at, n.id limit 1) as next_float
            from (select x.*, row_number() over (partition by x.outlet_id order by x.closed_at desc, x.id desc) as rn
                    from shifts x where x.shop_id = p_shop and x.closed_at is not null) h
           where (h.rn = 1 or h.closed_at >= now() - interval '62 days')
             and not app.books_before_start(p_shop, app.books_day(h.closed_at))
           order by (h.rn = 1) desc, h.closed_at desc limit 200) s
$$;

create function app.b5_cashbook(p_shop uuid, p_key text, p_from date, p_to date) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_account uuid := (select id from books_accounts where shop_id = p_shop and system_key = p_key);
  v_open bigint;
  v_rows jsonb;
begin
  select coalesce(sum(l.debit_sen - l.credit_sen), 0)::bigint into v_open
    from journal_lines l join journal_entries e on e.shop_id = p_shop and e.id = l.entry_id
   where l.shop_id = p_shop and l.account_id = v_account and e.source_date < p_from;
  select coalesce(jsonb_agg(jsonb_build_object('date', x.source_date, 'memo', x.memo, 'inSen', x.debit_sen, 'outSen', x.credit_sen,
           'balanceSen', v_open + x.run) order by x.source_date, x.entry_no), '[]') into v_rows
    from (
      select e.source_date, e.entry_no, e.memo, l.debit_sen, l.credit_sen,
             sum(l.debit_sen - l.credit_sen) over (order by e.source_date, e.entry_no)::bigint as run
        from journal_lines l join journal_entries e on e.shop_id = p_shop and e.id = l.entry_id
       where l.shop_id = p_shop and l.account_id = v_account and e.source_date between p_from and p_to
       order by e.source_date, e.entry_no limit 3001) x;
  if jsonb_array_length(v_rows) > 3000 then
    raise exception 'rejected: that is too long to show at once; choose a shorter period';
  end if;
  return jsonb_build_object('openingSen', v_open, 'rows', v_rows);
end
$$;

create function app.b5_bank_check(p_shop uuid, p_bank uuid, p_to date) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_start date := coalesce((select start_date from books_settings where shop_id = p_shop), date '2000-01-01');
  v_lines jsonb;
  v_book jsonb;
  v_suggest jsonb := '[]';
  v_taken uuid[] := '{}';
  v_match uuid;
  r record;
begin
  select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'date', s.line_date, 'description', s.description, 'sen', s.amount_sen)
           order by s.line_date, s.id), '[]') into v_lines
    from (select * from bank_lines s where s.shop_id = p_shop and s.bank_account_id = p_bank and s.removed_at is null
             and s.line_date between v_start and p_to
             and not exists (select 1 from bank_matches m where m.shop_id = p_shop and m.bank_line_id = s.id and m.removed_at is null)
           order by s.line_date, s.id limit 500) s;
  select coalesce(jsonb_agg(jsonb_build_object('id', k.id, 'date', k.day, 'memo', k.memo, 'sen', k.sen) order by k.day, k.id), '[]')
    into v_book
    from (select * from app.b5_book_lines(p_shop, p_bank, p_to) k
           where not exists (select 1 from bank_matches m where m.shop_id = p_shop and m.journal_line_id = k.id and m.removed_at is null)
           order by k.day, k.id limit 1000) k;
  -- A suggestion is one entry of the same amount within five days, the closest day first. The owner confirms each.
  for r in select (e.v ->> 'id')::uuid as id, (e.v ->> 'date')::date as day, (e.v ->> 'sen')::bigint as sen
             from jsonb_array_elements(v_lines) e(v) loop
    select (b.v ->> 'id')::uuid into v_match from jsonb_array_elements(v_book) b(v)
     where (b.v ->> 'sen')::bigint = r.sen and abs((b.v ->> 'date')::date - r.day) <= 5 and not ((b.v ->> 'id')::uuid = any (v_taken))
     -- A customer payment that was cancelled is suggested only when nothing else fits (a bounced cheque shows both ways).
     order by exists (select 1 from journal_lines l
                        join journal_entries e on e.shop_id = p_shop and e.id = l.entry_id and e.source_type like 'ar_receipt%'
                        join ar_receipts c on c.shop_id = p_shop and c.id::text = e.source_id and c.cancelled_date is not null
                       where l.shop_id = p_shop and l.id = (b.v ->> 'id')::uuid),
              abs((b.v ->> 'date')::date - r.day), b.v ->> 'date', b.v ->> 'id' limit 1;
    if v_match is not null then
      v_taken := v_taken || v_match;
      v_suggest := v_suggest || jsonb_build_object('bankLineId', r.id, 'journalLineId', v_match);
    end if;
  end loop;
  return app.b5_bank_position(p_shop, p_bank, p_to) || jsonb_build_object(
    'bankLines', v_lines, 'bookLines', v_book, 'suggestions', v_suggest,
    'statementSen', (select balance_sen from bank_statement_balances
                      where shop_id = p_shop and bank_account_id = p_bank and statement_date = p_to order by seq desc limit 1),
    'fileBalanceSen', (select balance_sen from bank_lines where shop_id = p_shop and bank_account_id = p_bank and removed_at is null
                        and line_date <= p_to and balance_sen is not null order by line_date desc, imported_at desc, id desc limit 1),
    'matched', coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'date', s.line_date, 'description', s.description,
                  'sen', s.amount_sen) order by s.line_date desc, s.id)
                from (select * from bank_lines s where s.shop_id = p_shop and s.bank_account_id = p_bank and s.removed_at is null
                        and s.line_date between date_trunc('month', p_to)::date and p_to
                        and exists (select 1 from bank_matches m where m.shop_id = p_shop and m.bank_line_id = s.id and m.removed_at is null)
                       order by s.line_date desc, s.id limit 200) s), '[]'),
    'uploads', coalesce((select jsonb_agg(jsonb_build_object('batchId', u.batch_id, 'at', u.at, 'lines', u.n, 'from', u.first,
                  'to', u.last) order by u.at desc)
                from (select batch_id, min(imported_at) as at, count(*) as n, min(line_date) as first, max(line_date) as last
                        from bank_lines where shop_id = p_shop and bank_account_id = p_bank and removed_at is null
                       group by batch_id order by min(imported_at) desc limit 10) u), '[]'));
end
$$;

-- Event edition: what the event made. Sales are those of the cash boxes opened on its days (as the Event report counts them).
create function app.b5_event_profit(p_shop uuid, p_event text) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  e events;
  v_to date;
  v_report jsonb;
  v_sales bigint;
  v_cost bigint;
  v_no_cost integer;
  x record;
begin
  select * into e from events where shop_id = p_shop and id = p_event;
  if not found then
    raise exception 'rejected: unknown event';
  end if;
  v_to := case when e.status = 'running' then greatest(e.ends_on, app.books_day(now())) else e.ends_on end;
  v_report := public.bo_event_sales(e.starts_on, v_to);
  select coalesce(sum((i ->> 'netSen')::bigint), 0)::bigint into v_sales from jsonb_array_elements(v_report -> 'items') i;
  with s as (
    select y.id, case when sh.id is not null and y.created_at < sh.opened_at + interval '24 hours'
             then least((sh.opened_at at time zone 'Asia/Kuala_Lumpur')::date, y.business_date) else y.business_date end as d
      from sales y left join shifts sh on sh.shop_id = p_shop and sh.id = y.shift_id
     where y.shop_id = p_shop and y.business_date between e.starts_on and v_to + 1
  ), rf as (
    select r.id, case when sh.id is not null and r.created_at < sh.opened_at + interval '24 hours'
             then least((sh.opened_at at time zone 'Asia/Kuala_Lumpur')::date, app.books_day(r.created_at))
             else app.books_day(r.created_at) end as d
      from refunds r left join shifts sh on sh.shop_id = p_shop and sh.id = r.shift_id
     where r.shop_id = p_shop and r.created_at >= app.myt_start(e.starts_on) and r.created_at < app.myt_start(v_to + 2)
  ), sold as (
    select l.variant_id, l.unit_cost_sen::bigint * l.qty as cost, l.unit_cost_sen
      from s join sale_lines l on l.shop_id = p_shop and l.sale_id = s.id where s.d between e.starts_on and v_to
  )
  select coalesce((select sum(cost) from sold), 0)::bigint
         - coalesce((select sum(rl.cost_sen) from rf join refund_lines rl on rl.shop_id = p_shop and rl.refund_id = rf.id and rl.restock
                      where rf.d between e.starts_on and v_to), 0)::bigint,
         (select count(distinct variant_id) from sold where coalesce(unit_cost_sen, 0) = 0)
    into v_cost, v_no_cost;
  select coalesce(sum(amount_sen) filter (where category in ('stall_rent', 'rent')), 0)::bigint as stall,
         coalesce(sum(amount_sen) filter (where category in ('helpers', 'wages')), 0)::bigint as helpers,
         coalesce(sum(amount_sen) filter (where category = 'stock'), 0)::bigint as bought,
         coalesce(sum(amount_sen) filter (where category not in ('stall_rent', 'rent', 'helpers', 'wages', 'stock')), 0)::bigint as other
    into x from expenses where shop_id = p_shop and event_id = p_event and cancelled_at is null;
  return jsonb_build_object('salesSen', v_sales, 'stallSen', x.stall, 'helpersSen', x.helpers, 'otherSen', x.other,
    'stockBoughtSen', x.bought, 'soldCostSen', v_cost, 'itemsWithoutCost', v_no_cost,
    -- Stock written down as bought for the event counts instead of the item cost prices, never both.
    'stockSen', case when x.bought > 0 then x.bought else v_cost end,
    'profitSen', v_sales - x.stall - x.helpers - x.other - case when x.bought > 0 then x.bought else v_cost end,
    'from', e.starts_on, 'to', v_to, 'expenses', app.b5_expense_rows(p_shop, null, null, p_event));
end
$$;

create function public.bo_money(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_json_checked boolean := app.check_json(p);
  v_shop uuid := app.active_shop_id();
  v_op text;
  v_from date;
  v_to date;
  v_bank uuid;
  v_pot text;
begin
  perform require_owner();
  perform app.assert_bo_permission('bookkeeping');
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  v_op := p ->> 'op';
  if v_op = 'overview' then
    return app.b5_overview(v_shop);
  end if;
  -- A shop that had the add-on can still read what it recorded then.
  if v_op is distinct from 'event_profit' and v_op is distinct from 'drawer' and v_op is distinct from 'shifts'
     and app.event_costs_only(v_shop)
     and not exists (select 1 from books_settings where shop_id = v_shop) then
    raise exception 'rejected: bookkeeping is not part of this shop''s plan';
  end if;
  if v_op = 'recurring' then
    return app.b5_recurring(v_shop);
  end if;
  if v_op = 'drawer' then
    return app.b5_drawer(v_shop);
  end if;
  if v_op = 'shifts' then
    return jsonb_build_object('rows', app.b5_shifts(v_shop));
  end if;
  if v_op = 'event_profit' then
    return app.b5_event_profit(v_shop, app.b5_text(p, 'event_id', 64));
  end if;
  if v_op = 'photo' then
    -- pending: the file never arrived, so it may be added again. Null: there was one and it is gone.
    return coalesce((select case when to_jsonb(f) ->> 'pending' = 'true' then jsonb_build_object('pending', true)
                                 else jsonb_build_object('mime', f.mime, 'data', d.data) end
        from expenses x
        join ap_photos f on f.shop_id = v_shop and f.id = x.photo_id
        left join ap_photo_data d on d.shop_id = v_shop and d.ap_photo_id = f.id
       where x.shop_id = v_shop and x.id = app.po_uuid(p, 'id')
         and (d.ap_photo_id is not null or to_jsonb(f) ->> 'pending' = 'true')), 'null'::jsonb);
  end if;
  if v_op = 'bank_check' then
    v_bank := app.b5_bank(v_shop, p, 'bank_account_id');
    if v_bank is null then
      raise exception 'rejected: choose the bank account';
    end if;
    return app.b5_bank_check(v_shop, v_bank, app.books_date(p, 'date'));
  end if;
  v_from := app.books_date(p, 'from');
  v_to := app.books_date(p, 'to');
  if v_to < v_from then
    raise exception 'rejected: bad date';
  end if;
  if v_op = 'expenses' then
    return jsonb_build_object('rows', app.b5_expense_rows(v_shop, v_from, v_to, null));
  end if;
  if v_op = 'moves' then
    return jsonb_build_object('rows', coalesce((
      select jsonb_agg(jsonb_build_object('id', m.id, 'date', m.move_date, 'amountSen', m.amount_sen, 'feeSen', m.fee_sen,
               'from', app.b5_pot_label(v_shop, m.from_pot, m.from_bank_account_id),
               'to', app.b5_pot_label(v_shop, m.to_pot, m.to_bank_account_id), 'note', m.note, 'by', m.created_by_label,
               'cancelled', m.cancelled_at is not null) order by m.move_date desc, m.created_at desc)
        from (select * from money_moves where shop_id = v_shop and move_date between v_from and v_to
               order by move_date desc, created_at desc limit 500) m), '[]'));
  end if;
  if v_op = 'cashbook' then
    v_pot := p ->> 'pot';
    if v_pot is null or v_pot not in ('cash', 'petty', 'bank') then
      raise exception 'rejected: bad payload';
    end if;
    return app.b5_cashbook(v_shop, case v_pot when 'cash' then 'cash' when 'petty' then 'petty_cash'
      else app.b5_bank_key(v_shop, app.b5_bank(v_shop, p, 'bank_account_id')) end, v_from, v_to);
  end if;
  raise exception 'rejected: bad payload';
end
$$;

revoke all on function app.b5_text(jsonb, text, integer), app.b5_positive(jsonb, text), app.b5_past_date(jsonb, text),
  app.b5_bank(uuid, jsonb, text), app.b5_movements(uuid), app.books_records(uuid), app.books_items(uuid), app.books_link(uuid, text, uuid, jsonb), app.b5_active_bank(uuid, jsonb, text), app.b5_paying_line(uuid, jsonb), app.b5_match_paid(uuid, uuid, text, uuid),
  app.b5_match(uuid, uuid, uuid[]), app.b5_match_new(uuid, bank_lines, text, uuid), app.b5_statement_line(uuid, jsonb),
  app.b5_expense_photo(uuid, jsonb), app.b5_add_expense(uuid, jsonb), app.b5_add_move(uuid, jsonb), app.b5_undo(uuid, text, uuid, text), app.b5_cancel_move(uuid, uuid, text),
  app.b5_cancel_expense(uuid, uuid, text), app.b5_import_statement(uuid, jsonb), app.b5_balance(uuid, text), app.b5_overview(uuid),
  app.b5_expense_rows(uuid, date, date, text), app.b5_recurring(uuid), app.b5_drawer(uuid), app.b5_shifts(uuid),
  app.books_till_items(uuid), app.books_live_links(uuid),
  app.b5_cashbook(uuid, text, date, date), app.b5_bank_check(uuid, uuid, date), app.b5_event_profit(uuid, text),
  bo_money(jsonb), bo_money_write(jsonb)
  from public, anon, authenticated;
grant execute on function bo_money(jsonb), bo_money_write(jsonb) to authenticated;

select app.apply_permission_gates();
