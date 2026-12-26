-- Moving the books' start date. Accounts were chosen from the old start for some records (supplier bills and their payments,
-- customer payments, equipment already owned, starting balances), so those are reversed and posted again, or the new date is
-- refused and nothing changes. Everything else is posted from its own date and needs nothing.

create function app.books_start_check(p_shop uuid, p_old date, p_new date) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_name text;
begin
  perform app.books_lock(p_shop);
  if exists (select 1 from (select distinct on (e.month) e.locked from books_period_events e where e.shop_id = p_shop
                             order by e.month, e.seq desc) x where x.locked)
     or exists (select 1 from year_closes where shop_id = p_shop and undone_at is null) then
    raise exception 'rejected: the start date cannot change while a month is locked or a year is closed; unlock it (or undo the year-end close) first';
  end if;
  -- Entered as already owned, bought between the two dates: the books would now hold its purchase as well.
  select a.name into v_name from fixed_assets a where a.shop_id = p_shop and a.cancelled_at is null and a.paid_from = 'already'
     and a.bought_date >= p_new and a.bought_date < p_old order by a.bought_date limit 1;
  if found then
    raise exception 'rejected: "%" was entered as already owned but was bought after that date; take it off Equipment and vehicles, then enter it again', v_name;
  end if;
  select a.name into v_name from fixed_assets a where a.shop_id = p_shop and a.cancelled_at is null and a.paid_from <> 'already'
     and a.bought_date < p_new and a.bought_date >= p_old order by a.bought_date limit 1;
  if found then
    raise exception 'rejected: "%" was bought before that date and entered as paid for; take it off Equipment and vehicles first', v_name;
  end if;
end
$$;

create function app.books_start_moved(p_shop uuid, p_old date, p_new date) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  -- Only what is dated between the two starts, or before both, can have been booked by the old one.
  v_edge date := greatest(p_old, p_new);
  r record;
  a record;
begin
  -- A starting balance belongs to the old first day; it is entered again. Money said to be from before the books may be
  -- inside them once the start moves earlier, so that is said again too.
  for r in select id from money_moves where shop_id = p_shop and cancelled_at is null
              and ((from_pot = 'opening' and to_pot in ('petty', 'bank')) or (p_new < p_old and 'opening' in (from_pot, to_pot))) loop
    perform app.b5_cancel_move(p_shop, r.id, 'The start date of the books changed');
  end loop;
  -- Skipped as "nothing to book" under the old date; it may not be under the new one.
  delete from books_skipped where shop_id = p_shop
     and source_type in ('ap_bill', 'ar_alloc', 'ar_alloc_undo', 'ar_receipt_undo');
  for r in select b.id from ap_bills b where b.shop_id = p_shop and b.kind = 'bill' and b.status = 'approved'
              and (b.bill_date < v_edge or exists (
                    select 1 from ap_bill_receipts x join purchase_receipts c on c.shop_id = p_shop and c.id = x.receipt_id
                     where x.shop_id = p_shop and x.ap_bill_id = b.id and x.active and app.books_day(c.received_at) < v_edge)) loop
    perform app.books_redo(p_shop, 'ap_bill', r.id::text);
  end loop;
  for r in select x.id, 'ar_alloc' as type from ar_allocations x join ar_receipts c on c.shop_id = p_shop and c.id = x.ar_receipt_id
             where x.shop_id = p_shop and c.receipt_date < v_edge
           union all
           select x.id, 'ar_alloc_undo' from ar_allocations x join ar_receipts c on c.shop_id = p_shop and c.id = x.ar_receipt_id
             where x.shop_id = p_shop and c.receipt_date < v_edge
           union all
           select c.id, 'ar_receipt_undo' from ar_receipts c where c.shop_id = p_shop and c.receipt_date < v_edge loop
    perform app.books_redo(p_shop, r.type, r.id::text);
  end loop;
  -- Equipment already owned starts to be written down from the later of its purchase and the new start.
  for a in select * from fixed_assets where shop_id = p_shop and cancelled_at is null and paid_from = 'already'
              and start_month <> date_trunc('month', greatest(bought_date, p_new))::date loop
    for r in select e.id from journal_entries e where e.shop_id = p_shop and e.source_type = 'depreciation'
                and starts_with(e.source_id, a.id::text || ':')
                and not exists (select 1 from journal_entries x where x.shop_id = p_shop and x.reverses = e.id) loop
      perform app.books_reverse(p_shop, r.id, 'Booked again: the start date of the books changed');
    end loop;
    update fixed_assets set start_month = date_trunc('month', greatest(bought_date, p_new))::date where shop_id = p_shop and id = a.id;
    -- The sale is posted again in place, so a bank match on its money stays.
    perform app.books_redo(p_shop, 'asset_dispose', a.id::text || ':' || a.dispose_gen);
  end loop;
end
$$;

revoke all on function app.books_start_check(uuid, date, date), app.books_start_moved(uuid, date, date)
  from public, anon, authenticated;
