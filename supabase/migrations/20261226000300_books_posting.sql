-- Bookkeeping, part 4: what each POS record becomes in the books. No trigger is on any POS table: these functions read the POS records afterwards, so nothing here can fail,
-- slow or refuse a sale or a sync. In a line, a positive amount is a debit and a negative one a credit.

insert into app.books_sources (source_type, ord) values
  ('sale', 10), ('refund', 20), ('deposit', 30), ('credit', 40), ('cash', 50), ('shift', 60), ('stock', 70), ('ingredient', 80);

-- ---------------------------------------------------------------------------
-- Drawer money. Only the till moves 'cash': its sales, refunds, deposits, cash in and out, count differences and changes
-- between two shifts. Cash the back office records through the drawer posts against 'drawer_open' ("Drawer money not explained
-- yet"), where it cancels against what the till saw of it. It posts against 'cash' itself when no till saw it: money taken (or
-- put in) after a shift's closing count (p_after), and days before the shop first used the till.
-- ---------------------------------------------------------------------------
create function app.books_till_day(p_shop uuid) returns date
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select least(
    (select app.books_day(min(opened_at)) from shifts where shop_id = p_shop),
    (select app.books_day(min(created_at)) from cash_movements where shop_id = p_shop),
    -- History clean-up may have deleted the till records: the books still remember them, and what it kept of the drawers.
    -- The entry for the drawers as the books started ('start#n') is dated on the start day, not on a day of the till.
    (select min(source_date) from journal_entries where shop_id = p_shop and source_type in ('cash', 'shift', 'shift_gap')
       and not (source_type = 'shift_gap' and source_id like 'start#%')),
    (select app.books_day(min(at)) from books_skipped where shop_id = p_shop
       and source_type in ('gap_done', 'drawer_held', 'drawer_left', 'drawer_first')))
$$;

create function app.books_drawer_key(p_shop uuid, p_day date, p_after text default null) returns text
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select case when p_after is not null or p_day < coalesce(app.books_till_day(p_shop), p_day + 1) then 'cash' else 'drawer_open' end
$$;

-- A payment type of a record made at the back office (not on a till, which counts its own cash).
create function app.books_office_key(p_shop uuid, p_method text, p_day date) returns text
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select case when app.books_method_key(p_shop, p_method) = 'cash' then app.books_drawer_key(p_shop, p_day)
              else app.books_method_key(p_shop, p_method) end
$$;

-- ---------------------------------------------------------------------------
-- Sales (voided ones too: the void is a refund of its own)
-- ---------------------------------------------------------------------------
create function app.books_pending_sale(p_shop uuid, p_from date) returns table (source_id text, source_date date)
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select s.id, s.business_date from sales s where s.shop_id = p_shop and s.business_date >= p_from
$$;

create function app.books_post_sale(p_shop uuid, p_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  s sales;
  l record;
  v_deposit_key text := 'deposits';
begin
  select * into s from sales where shop_id = p_shop and id = p_id;
  if not found then
    return;
  end if;
  select coalesce(sum(x.gross_sen), 0)::bigint as gross, coalesce(sum(x.net_sen), 0)::bigint as net,
         coalesce(sum(x.unit_cost_sen::bigint * x.qty) filter (where not coalesce(v.made_to_order, false)), 0)::bigint as cost_stock,
         coalesce(sum(x.unit_cost_sen::bigint * x.qty) filter (where coalesce(v.made_to_order, false)), 0)::bigint as cost_made
    into l
    from sale_lines x left join variants v on v.shop_id = p_shop and v.id = x.variant_id
   where x.shop_id = p_shop and x.sale_id = p_id;
  -- A deposit that was no longer there to use (two tablets offline) is money still to be sorted out.
  if s.deposit_sen > 0 and not exists (select 1 from deposit_events e
       where e.shop_id = p_shop and e.id = s.deposit_id || ':applied:' || s.id and not e.conflict) then
    v_deposit_key := 'suspense';
  end if;
  perform app.books_put(p_shop, s.business_date, 'sale', s.id, 'Sale ' || s.receipt_no, jsonb_build_array(
    app.books_line(case when s.device_id = 'BO' then app.books_office_key(p_shop, s.payment_method, s.business_date)
                        else app.books_method_key(p_shop, s.payment_method) end, s.total_sen::bigint - s.deposit_sen),
    app.books_line(v_deposit_key, s.deposit_sen),
    app.books_line('discounts', l.gross - l.net),
    app.books_line('sales', -l.gross),
    app.books_line('sst', -s.sst_sen::bigint),
    app.books_line('service_charge', -s.service_charge_sen::bigint),
    app.books_line('rounding', -s.rounding_adjustment_sen::bigint),
    app.books_line('cogs', l.cost_stock + l.cost_made),
    app.books_line('inventory', -l.cost_stock),
    app.books_line('made', -l.cost_made)));
end
$$;

-- ---------------------------------------------------------------------------
-- Refunds and voids
-- ---------------------------------------------------------------------------
create function app.books_pending_refund(p_shop uuid, p_from date) returns table (source_id text, source_date date)
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select r.id, app.books_day(r.created_at) from refunds r
   where r.shop_id = p_shop and r.created_at >= (p_from::timestamp at time zone 'Asia/Kuala_Lumpur')
$$;

create function app.books_post_refund(p_shop uuid, p_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  r refunds;
  l record;
begin
  select * into r from refunds where shop_id = p_shop and id = p_id;
  if not found then
    return;
  end if;
  select coalesce(sum(x.net_sen), 0)::bigint as net, coalesce(sum(x.sst_sen), 0)::bigint as sst,
         coalesce(sum(x.cost_sen), 0)::bigint as cost,
         coalesce(sum(x.cost_sen) filter (where x.restock and not coalesce(v.made_to_order, false)), 0)::bigint as back_stock,
         coalesce(sum(x.cost_sen) filter (where x.restock and coalesce(v.made_to_order, false)), 0)::bigint as back_made
    into l
    from refund_lines x
    join sale_lines sl on sl.shop_id = p_shop and sl.id = x.sale_line_id
    left join variants v on v.shop_id = p_shop and v.id = sl.variant_id
   where x.shop_id = p_shop and x.refund_id = p_id;
  perform app.books_put(p_shop, app.books_day(r.created_at), 'refund', r.id,
    case when r.is_void then 'Void of sale ' else 'Refund of sale ' end
      || coalesce((select receipt_no from sales where shop_id = p_shop and id = r.sale_id), ''),
    jsonb_build_array(
      app.books_line('refunds', l.net),
      app.books_line('sst', l.sst + r.service_charge_sst_sen),
      app.books_line('service_charge', r.service_charge_sen::bigint),
      app.books_line('rounding', r.rounding_adjustment_sen::bigint),
      app.books_line(case when r.device_id = 'BO' then app.books_office_key(p_shop, r.method, app.books_day(r.created_at))
                          else app.books_method_key(p_shop, r.method) end, -r.total_sen::bigint),
      app.books_line('cogs', -l.cost),
      app.books_line('inventory', l.back_stock),
      app.books_line('made', l.back_made),
      app.books_line('wastage', l.cost - l.back_stock - l.back_made)));
end
$$;

-- ---------------------------------------------------------------------------
-- Deposits for bookings. Using one on a bill is part of the sale's own entry.
-- ---------------------------------------------------------------------------
create function app.books_pending_deposit(p_shop uuid, p_from date) returns table (source_id text, source_date date)
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select e.id, app.books_day(e.created_at) from deposit_events e
   where e.shop_id = p_shop and e.sen > 0 and e.created_at >= (p_from::timestamp at time zone 'Asia/Kuala_Lumpur')
     and (e.kind in ('taken', 'refunded') or (e.kind = 'forfeited' and not e.conflict))
$$;

create function app.books_post_deposit(p_shop uuid, p_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  e deposit_events;
  v_money text;
  v_receipt text;
  v_lines jsonb;
begin
  select * into e from deposit_events where shop_id = p_shop and id = p_id;
  if not found then
    return;
  end if;
  v_money := app.books_method_key(p_shop, e.method);
  v_receipt := coalesce((select receipt_no from deposits where shop_id = p_shop and id = e.deposit_id), '');
  v_lines := case e.kind
    when 'taken' then jsonb_build_array(app.books_line(v_money, e.sen), app.books_line('deposits', -e.sen::bigint))
    -- Money given back for a deposit that was already settled is to be sorted out.
    when 'refunded' then jsonb_build_array(
      app.books_line(case when e.conflict then 'suspense' else 'deposits' end, e.sen), app.books_line(v_money, -e.sen::bigint))
    else jsonb_build_array(app.books_line('deposits', e.sen), app.books_line('other_income', -e.sen::bigint))
  end;
  perform app.books_put(p_shop, app.books_day(e.created_at), 'deposit', e.id,
    case e.kind when 'taken' then 'Deposit taken ' when 'refunded' then 'Deposit given back ' else 'Deposit kept ' end || v_receipt,
    v_lines);
end
$$;

-- ---------------------------------------------------------------------------
-- Store credit top-ups and adjustments. Spending and refunding it are part of the sale's and the refund's entries.
-- ---------------------------------------------------------------------------
create function app.books_pending_credit(p_shop uuid, p_from date) returns table (source_id text, source_date date)
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select c.id, app.books_day(c.created_at) from credit_ledger c
   where c.shop_id = p_shop and c.kind in ('topup', 'adjust') and c.created_at >= (p_from::timestamp at time zone 'Asia/Kuala_Lumpur')
$$;

create function app.books_post_credit(p_shop uuid, p_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  c credit_ledger;
begin
  select * into c from credit_ledger where shop_id = p_shop and id = p_id;
  if not found then
    return;
  end if;
  perform app.books_put(p_shop, app.books_day(c.created_at), 'credit', c.id,
    case c.kind when 'topup' then 'Store credit top-up' else 'Store credit adjustment' end,
    jsonb_build_array(
      app.books_line(case when c.kind <> 'topup' then 'goodwill'
                          when c.device_id is null or c.device_id = 'BO' then app.books_office_key(p_shop, c.method, app.books_day(c.created_at))
                          else app.books_method_key(p_shop, c.method) end, c.amount_sen),
      app.books_line('store_credit', -c.amount_sen::bigint)));
end
$$;

-- ---------------------------------------------------------------------------
-- Cash put into or taken out of the drawer
-- ---------------------------------------------------------------------------
create function app.books_pending_cash(p_shop uuid, p_from date) returns table (source_id text, source_date date)
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select m.id, app.books_day(m.created_at) from cash_movements m
   where m.shop_id = p_shop and m.created_at >= (p_from::timestamp at time zone 'Asia/Kuala_Lumpur')
$$;

create function app.books_post_cash(p_shop uuid, p_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  m cash_movements;
  v_sen bigint;
begin
  select * into m from cash_movements where shop_id = p_shop and id = p_id;
  if not found then
    return;
  end if;
  v_sen := case m.kind when 'cash_in' then m.sen else -m.sen end;
  perform app.books_put(p_shop, app.books_day(m.created_at), 'cash', m.id,
    case m.kind when 'cash_in' then 'Cash in: ' else 'Cash out: ' end || m.reason,
    jsonb_build_array(app.books_line('cash', v_sen), app.books_line('drawer_open', -v_sen)));
end
$$;

-- ---------------------------------------------------------------------------
-- Till counted over or short. A count the owner corrects later is booked as the difference: 'shift id', then 'shift id#2'...
-- ---------------------------------------------------------------------------
create function app.books_shift_booked(p_shop uuid, p_shift text) returns bigint
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(sum(l.debit_sen - l.credit_sen), 0)::bigint
    from journal_entries e
    join journal_lines l on l.shop_id = p_shop and l.entry_id = e.id
    join books_accounts a on a.shop_id = p_shop and a.id = l.account_id and a.system_key = 'cash'
   where e.shop_id = p_shop and e.source_type = 'shift' and (e.source_id = p_shift or starts_with(e.source_id, p_shift || '#'))
$$;

create function app.books_pending_shift(p_shop uuid, p_from date) returns table (source_id text, source_date date)
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with booked as (
    select regexp_replace(e.source_id, '#[0-9]+$', '') as shift_id, count(distinct e.id) as n,
           coalesce(sum(l.debit_sen - l.credit_sen), 0)::bigint as sen
      from journal_entries e
      join journal_lines l on l.shop_id = p_shop and l.entry_id = e.id
      join books_accounts a on a.shop_id = p_shop and a.id = l.account_id and a.system_key = 'cash'
     where e.shop_id = p_shop and e.source_type = 'shift'
     group by 1
  )
  select case when b.n is null then s.id else s.id || '#' || (b.n + 1) end, app.books_day(s.closed_at)
    from shifts s left join booked b on b.shift_id = s.id
   where s.shop_id = p_shop and s.closed_at >= (p_from::timestamp at time zone 'Asia/Kuala_Lumpur')
     and coalesce(s.counted_cash_sen - s.expected_cash_sen, 0) <> coalesce(b.sen, 0)
$$;

create function app.books_post_shift(p_shop uuid, p_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  s shifts;
  v_shift text := regexp_replace(p_id, '#[0-9]+$', '');
  v_delta bigint;
begin
  select * into s from shifts where shop_id = p_shop and id = v_shift;
  if not found then
    return;
  end if;
  v_delta := coalesce(s.counted_cash_sen - s.expected_cash_sen, 0) - app.books_shift_booked(p_shop, v_shift);
  if v_delta = 0 then
    return;
  end if;
  perform app.books_add_entry(p_shop, app.books_day(s.closed_at), 'shift', p_id,
    case when p_id <> v_shift then 'Till count corrected' when v_delta > 0 then 'Till cash over' else 'Till cash short' end,
    jsonb_build_array(app.books_line('cash', v_delta), app.books_line('drawer_open', -v_delta)));
end
$$;

-- ---------------------------------------------------------------------------
-- Stock of goods. Sales, refunds and collections are in the sale's and refund's entries (their cost), so those movements are
-- not booked again. Transfers between the shop's own outlets change nothing until something is lost on the way. The
-- "balance carried forward" rows that history clean-up writes are not new stock.
-- ---------------------------------------------------------------------------
create function app.books_pending_stock(p_shop uuid, p_from date) returns table (source_id text, source_date date)
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select m.id, app.books_day(m.created_at) from stock_movements m
   where m.shop_id = p_shop and m.created_at >= (p_from::timestamp at time zone 'Asia/Kuala_Lumpur') and m.qty <> 0
     and m.type in ('supplier_in', 'baked_in', 'disposal', 'adjustment', 'markdown_out', 'markdown_in', 'transfer_loss')
     and not starts_with(m.id, 'purge:')
$$;

create function app.books_post_stock(p_shop uuid, p_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  m stock_movements;
  v record;
  v_sen bigint;
  v_other text;
  v_memo text;
begin
  select * into m from stock_movements where shop_id = p_shop and id = p_id;
  if not found then
    return;
  end if;
  select x.cost_sen, x.sold_by, i.name || ' ' || x.name as label into v
    from variants x join items i on i.shop_id = p_shop and i.id = x.item_id where x.shop_id = p_shop and x.id = m.variant_id;
  v_sen := app.movement_cost_sen(m.qty, coalesce(m.unit_cost_sen, v.cost_sen, 0), v.sold_by);
  v_other := case m.type when 'supplier_in' then 'grni' when 'baked_in' then 'made' when 'disposal' then 'wastage'
                         when 'transfer_loss' then 'wastage' else 'stock_adjust' end;
  v_memo := case m.type when 'supplier_in' then 'Goods received: ' when 'baked_in' then 'Made: ' when 'disposal' then 'Thrown away: '
                        when 'transfer_loss' then 'Lost in transfer: ' when 'adjustment' then 'Stock adjusted: '
                        else 'Marked down: ' end || coalesce(v.label, '');
  perform app.books_put(p_shop, app.books_day(m.created_at), 'stock', m.id, v_memo,
    jsonb_build_array(app.books_line('inventory', v_sen), app.books_line(v_other, -v_sen)));
end
$$;

-- ---------------------------------------------------------------------------
-- Stock of ingredients. A movement has no cost of its own except a delivery: the ingredient's cost when it is posted.
-- ---------------------------------------------------------------------------
create function app.books_pending_ingredient(p_shop uuid, p_from date) returns table (source_id text, source_date date)
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select m.id::text, app.books_day(m.created_at) from ingredient_movements m
   where m.shop_id = p_shop and m.created_at >= (p_from::timestamp at time zone 'Asia/Kuala_Lumpur')
$$;

create function app.books_post_ingredient(p_shop uuid, p_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  m ingredient_movements;
  i ingredients;
  v_sen bigint;
  v_other text;
begin
  select * into m from ingredient_movements where shop_id = p_shop and id = p_id::uuid;
  if not found then
    return;
  end if;
  select * into i from ingredients where shop_id = p_shop and id = m.ingredient_id;
  v_sen := case
    when m.type = 'supplier_in' and m.purchase_qty is not null and m.purchase_unit_cost_sen is not null
      then m.purchase_qty::bigint * m.purchase_unit_cost_sen
    else round(m.qty::numeric * i.cost_per_purchase_unit_sen / i.purchase_unit_size)::bigint
  end;
  v_other := case m.type when 'supplier_in' then 'grni' when 'disposal' then 'wastage' when 'adjustment' then 'stock_adjust' else 'made' end;
  perform app.books_put(p_shop, app.books_day(m.created_at), 'ingredient', m.id::text,
    case m.type when 'supplier_in' then 'Ingredients received: ' when 'disposal' then 'Ingredients thrown away: '
                when 'adjustment' then 'Ingredient stock adjusted: ' when 'void_return' then 'Ingredients put back: '
                else 'Ingredients used: ' end || i.name,
    jsonb_build_array(app.books_line('ingredients', v_sen), app.books_line(v_other, -v_sen)));
end
$$;

revoke all on function
  app.books_till_day(uuid), app.books_drawer_key(uuid, date, text), app.books_office_key(uuid, text, date),
  app.books_pending_sale(uuid, date), app.books_post_sale(uuid, text), app.books_pending_refund(uuid, date), app.books_post_refund(uuid, text),
  app.books_pending_deposit(uuid, date), app.books_post_deposit(uuid, text), app.books_pending_credit(uuid, date),
  app.books_post_credit(uuid, text), app.books_pending_cash(uuid, date), app.books_post_cash(uuid, text),
  app.books_shift_booked(uuid, text), app.books_pending_shift(uuid, date), app.books_post_shift(uuid, text),
  app.books_pending_stock(uuid, date), app.books_post_stock(uuid, text), app.books_pending_ingredient(uuid, date),
  app.books_post_ingredient(uuid, text)
  from public, anon, authenticated;
