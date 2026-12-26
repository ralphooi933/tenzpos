-- Accounts payable, part 2: what supplier bills, credit notes and payments book, the two back-office calls, and the
-- payables line of "Check the books".
--
-- Who may do what (the server decides, whatever a screen shows):
--   purchasing or bookkeeping   enter and change drafts, supplier details, see drafts
--   bookkeeping                 approve, cancel, pay, undo, apply credit notes, due list, statements, ticks
--   the owner                   bank details in full, and approving a bill they entered themselves (noted as self-approved)
-- Nobody else approves a bill they entered or last changed.

-- ---------------------------------------------------------------------------
-- Posting. A bill: Dr what it was for, Cr payables. A credit note: the other way round. A payment: Dr payables, Cr bank or cash.
-- Deliveries already booked as "goods received, bill not yet entered" are cleared from there, and whatever the bill differs by
-- (price, quantity, the supplier's SST) goes to stock adjustments.
-- ---------------------------------------------------------------------------
insert into app.books_sources (source_type, ord) values ('ap_bill', 100), ('ap_credit', 110), ('ap_payment', 120);

-- A bill dated before the books start whose goods (some of them) arrived on or after the start is booked on the start date,
-- for the part that belongs to those deliveries. The rest is part of the opening balances.
create function app.books_pending_ap_bill(p_shop uuid, p_from date) returns table (source_id text, source_date date)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select b.id::text, greatest(b.bill_date, p_from) from ap_bills b
   where b.shop_id = p_shop and b.kind = 'bill' and b.status = 'approved' and (b.bill_date >= p_from or exists (
     select 1 from ap_bill_receipts r join purchase_receipts c on c.shop_id = p_shop and c.id = r.receipt_id
      where r.shop_id = p_shop and r.ap_bill_id = b.id and r.active and app.books_day(c.received_at) >= p_from))
$$;

-- What of a bill dated before the books start belongs to the opening balances (all of it when nothing arrived since).
create function app.ap_opening_part(p_shop uuid, b ap_bills) returns bigint
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select case when b.kind <> 'bill' or st.start_date is null or b.bill_date >= st.start_date then 0
              when x.since = 0 then b.total_sen
              else least(x.before, b.total_sen) end::bigint
    from (select (select start_date from books_settings where shop_id = p_shop) as start_date) st
   cross join lateral (
     select count(*) filter (where app.books_day(c.received_at) >= st.start_date) as since,
            coalesce(sum(r.amount_sen) filter (where app.books_day(c.received_at) < st.start_date), 0)::bigint as before
       from ap_bill_receipts r join purchase_receipts c on c.shop_id = p_shop and c.id = r.receipt_id
      where r.shop_id = p_shop and r.ap_bill_id = b.id and r.active) x
$$;

-- What was paid (or set off by a credit note) before the books started, beyond the opening part: money that left before the
-- books began for goods that arrived after, so it is not owed on the start date.
create function app.ap_prepaid(p_shop uuid, b ap_bills) returns bigint
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select least(b.total_sen - app.ap_opening_part(p_shop, b), greatest(coalesce((
      select sum(a.amount_sen) from ap_allocations a
        left join ap_payments m on m.shop_id = p_shop and m.id = a.ap_payment_id
        left join ap_bills n on n.shop_id = p_shop and n.id = a.ap_credit_id
       where a.shop_id = p_shop and a.ap_bill_id = b.id and a.active
         and app.books_before_start(p_shop, coalesce(m.pay_date, n.bill_date))), 0) - app.ap_opening_part(p_shop, b), 0))::bigint
$$;

-- A payment dated before the start changes what such a bill owes on the start date: book the bill again.
create function app.ap_redo_predated(p_shop uuid, p_bills uuid[]) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  r record;
begin
  for r in select id from ap_bills b where b.shop_id = p_shop and b.id = any (p_bills) and b.kind = 'bill'
              and app.books_before_start(p_shop, b.bill_date) loop
    perform app.books_redo(p_shop, 'ap_bill', r.id::text);
  end loop;
end
$$;

-- A credit note dated before the start, set against a bill dated before it, changes what that bill owed on the first day:
-- the opening figures, which are the owner's or the accountant's to change.
create function app.ap_gate_credit(p_shop uuid, b ap_bills) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if b.kind = 'credit' and app.books_before_start(p_shop, b.bill_date) and exists (
       select 1 from ap_allocations a join ap_bills x on x.shop_id = p_shop and x.id = a.ap_bill_id
        where a.shop_id = p_shop and a.ap_credit_id = b.id and a.active and app.books_before_start(p_shop, x.bill_date)) then
    perform app.books_equity_gate(p_shop);
  end if;
end
$$;

create function app.books_pending_ap_credit(p_shop uuid, p_from date) returns table (source_id text, source_date date)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select b.id::text, b.bill_date from ap_bills b where b.shop_id = p_shop and b.kind = 'credit' and b.status = 'approved' and b.bill_date >= p_from
$$;

create function app.books_pending_ap_payment(p_shop uuid, p_from date) returns table (source_id text, source_date date)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select p.id::text, p.pay_date from ap_payments p where p.shop_id = p_shop and p.status = 'done' and p.pay_date >= p_from
$$;

-- A bill dated in the books whose goods (some of them) arrived before the books started puts that part against the opening
-- balance difference.
create function app.ap_writes_opening(p_shop uuid, b ap_bills) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select not app.books_before_start(p_shop, b.bill_date) and exists (
    select 1 from ap_bill_receipts r join purchase_receipts c on c.shop_id = p_shop and c.id = r.receipt_id
     where r.shop_id = p_shop and r.ap_bill_id = b.id and r.active and app.books_before_start(p_shop, app.books_day(c.received_at)))
$$;

create function app.books_post_ap_bill(p_shop uuid, p_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  b ap_bills;
  v_start date := (select start_date from books_settings where shop_id = p_shop);
  v_lines jsonb;
  v_grni bigint;
  v_before bigint;
  v_split bigint;
  v_label text;
  v_early bigint;
  v_owed bigint;
  v_prepaid bigint;
begin
  select * into b from ap_bills where shop_id = p_shop and id = p_id::uuid;
  if not found then
    return;
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('account', account_id, 'sen', case b.kind when 'bill' then amount_sen else -amount_sen end)
                            order by line_no), '[]'), coalesce(sum(amount_sen), 0)::bigint
    into v_lines, v_split from ap_bill_lines where shop_id = p_shop and ap_bill_id = b.id;
  -- Deliveries from before the books started are already in the opening stock, not in "bill not yet entered".
  select coalesce(sum(r.amount_sen) filter (where app.books_day(c.received_at) >= v_start), 0)::bigint,
         coalesce(sum(r.amount_sen) filter (where app.books_day(c.received_at) < v_start), 0)::bigint
    into v_grni, v_before
    from ap_bill_receipts r join purchase_receipts c on c.shop_id = p_shop and c.id = r.receipt_id
   where r.shop_id = p_shop and r.ap_bill_id = b.id and r.active;
  v_owed := b.total_sen;
  v_prepaid := 0;
  if b.kind = 'bill' and b.bill_date < v_start then
    -- Dated before the books: only the part for deliveries since the start is booked here; earlier ones are opening debts.
    v_early := app.ap_opening_part(p_shop, b);
    v_owed := b.total_sen - v_early;
    v_prepaid := app.ap_prepaid(p_shop, b);
    v_before := 0;
  end if;
  if exists (select 1 from ap_bill_receipts where shop_id = p_shop and ap_bill_id = b.id and active) then
    v_lines := v_lines || app.books_line('grni', v_grni) || app.books_line('opening_difference', v_before)
                       || app.books_line('stock_adjust', v_owed - v_split - v_grni - v_before);
  end if;
  v_label := coalesce((select name from suppliers where shop_id = p_shop and id = b.supplier_id), b.supplier_name)
             || case when b.number <> '' then ' ' || b.number else '' end;
  perform app.books_put(p_shop, greatest(b.bill_date, v_start), case b.kind when 'bill' then 'ap_bill' else 'ap_credit' end, p_id,
    case b.kind when 'bill' then 'Supplier bill: ' else 'Supplier credit note: ' end || v_label,
    v_lines || jsonb_build_array(app.books_line('payables', case b.kind when 'bill' then v_prepaid - v_owed else b.total_sen end),
                                 app.books_line('opening_difference', -v_prepaid)));
end
$$;

create function app.books_post_ap_credit(p_shop uuid, p_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform app.books_post_ap_bill(p_shop, p_id);
end
$$;

create function app.books_post_ap_payment(p_shop uuid, p_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  p ap_payments;
  v_from text;
  v_account uuid;
begin
  select * into p from ap_payments where shop_id = p_shop and id = p_id::uuid;
  if not found then
    return;
  end if;
  v_from := case when p.method <> 'cash_drawer' then 'bank' else app.books_drawer_key(p_shop, p.pay_date, p.after_shift_id) end;
  -- The bank account it was paid from (app.b5_bank_key: the first when none was chosen).
  v_account := app.b5_account(p_shop, case when v_from = 'bank' then app.b5_bank_key(p_shop, p.bank_account_id) else v_from end);
  perform app.books_put(p_shop, p.pay_date, 'ap_payment', p_id,
    'Paid ' || coalesce((select name from suppliers where shop_id = p_shop and id = p.supplier_id), '')
      || case p.method when 'cash_drawer' then ' from the drawer' when 'bank' then ' by bank transfer' else ' by cheque' end,
    jsonb_build_array(app.books_line('payables', p.total_sen), jsonb_build_object('account', v_account, 'sen', -p.total_sen)));
end
$$;

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------
create function app.ap_can(p_key text) returns boolean
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform app.assert_bo_permission(p_key);
  return true;
exception when others then
  return false;
end
$$;

-- Accounts a bill may be for: stock, things bought to keep, deposits paid, running costs, and deliveries already recorded.
-- Never the stock accounts: stock goes up when goods are received in the app, and that delivery is already in the books against
-- `grni`. A bill on stock as well would count the goods twice.
create function app.ap_account_ok(a books_accounts) returns boolean
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select case
    when a.system_key in ('grni', 'stock_bought', 'stock_adjust', 'deposits_paid', 'equipment', 'goodwill') then true
    when a.system_key is not null then false
    else a.type in ('asset', 'expense', 'cost_of_sales') and not a.hidden end
$$;

-- Photos come in part 3, which replaces these two.
create function app.ap_photo_check(p_shop uuid, p_bill uuid) returns integer
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$ select 0 $$;
create function app.ap_drop_photos(p_shop uuid, p_bill uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$ begin end $$;

-- The same supplier and number, or the same total on the same day.
create function app.ap_duplicates(p_shop uuid, b ap_bills) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(jsonb_agg(x.j order by x.d desc), '[]') from (
    select o.bill_date as d, jsonb_build_object('id', o.id, 'number', o.number, 'date', o.bill_date, 'totalSen', o.total_sen,
             'supplier', coalesce(s.name, o.supplier_name), 'status', o.status,
             'why', case when b.number <> '' and lower(btrim(o.number)) = lower(btrim(b.number))
                              and (o.supplier_id = b.supplier_id) then 'number' else 'amount' end) as j
      from ap_bills o left join suppliers s on s.shop_id = p_shop and s.id = o.supplier_id
     where o.shop_id = p_shop and o.id <> b.id and o.kind = b.kind and o.status <> 'cancelled'
       and ((b.number <> '' and lower(btrim(o.number)) = lower(btrim(b.number)) and o.supplier_id = b.supplier_id)
            or (b.total_sen > 0 and o.total_sen = b.total_sen and o.bill_date = b.bill_date))
     limit 10) x
$$;

-- Where the bill differs from what was ordered and what arrived.
create function app.ap_match(p_shop uuid, b ap_bills) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  with rc as (
    select r.receipt_id, r.amount_sen from ap_bill_receipts r where r.shop_id = p_shop and r.ap_bill_id = b.id and r.active
  ), got as (
    select l.po_line_id, sum(l.qty)::bigint as qty, round(sum(l.unit_cost_sen::numeric * l.qty) / sum(l.qty))::bigint as cost
      from purchase_receipt_lines l join rc on rc.receipt_id = l.receipt_id where l.shop_id = p_shop group by l.po_line_id
  ), items as (
    select o.id as po_line_id, o.description, o.sold_by, o.qty_ordered, o.unit_cost_sen as order_cost, coalesce(got.qty, 0) as received,
           coalesce(got.cost, o.unit_cost_sen) as received_cost, i.qty as billed, i.unit_cost_sen as billed_cost
      from ap_bill_items i
      join purchase_order_lines o on o.shop_id = p_shop and o.id = i.po_line_id
      left join got on got.po_line_id = i.po_line_id
     where i.shop_id = p_shop and i.ap_bill_id = b.id
  ), sums as (
    select case when exists (select 1 from rc) then
             b.total_sen - (select coalesce(sum(amount_sen), 0) from rc)
               - (select coalesce(sum(amount_sen), 0) from ap_bill_lines where shop_id = p_shop and ap_bill_id = b.id)
           else 0 end::bigint as diff
  )
  select jsonb_build_object(
    'differenceSen', (select diff from sums),
    'items', coalesce((select jsonb_agg(jsonb_build_object('poLineId', po_line_id, 'description', description, 'soldBy', sold_by,
               'orderedQty', qty_ordered, 'receivedQty', received, 'billedQty', billed, 'orderCostSen', order_cost,
               'receivedCostSen', received_cost, 'billedCostSen', billed_cost,
               'qtyDiffers', billed <> received, 'priceDiffers', billed_cost <> received_cost or billed_cost <> order_cost)
             order by description) from items), '[]'),
    'differs', (select diff from sums) <> 0
               or exists (select 1 from items where billed <> received or billed_cost <> received_cost or billed_cost <> order_cost))
$$;

create function app.ap_bill_json(p_shop uuid, b ap_bills) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select jsonb_build_object('id', b.id, 'kind', b.kind, 'supplierId', b.supplier_id,
    'supplier', coalesce((select name from suppliers where shop_id = p_shop and id = b.supplier_id), b.supplier_name),
    'supplierName', b.supplier_name, 'number', b.number, 'date', b.bill_date, 'dueDate', b.due_date, 'totalSen', b.total_sen,
    'sstSen', b.sst_sen, 'einvoiceUuid', b.einvoice_uuid, 'note', b.note, 'poId', b.po_id, 'status', b.status,
    'settledSen', b.settled_sen, 'owedSen', case when b.status = 'approved' then b.total_sen - b.settled_sen else 0 end,
    'enteredBy', b.entered_label, 'enteredByMe', coalesce(b.entered_user = auth.uid() or b.edited_user = auth.uid(), false),
    'createdAt', b.created_at, 'version', b.version, 'approvedBy', b.approved_label, 'approvedAt', b.approved_at,
    'selfApproved', b.self_approved, 'cancelReason', b.cancel_reason,
    -- Dated before the books started, for goods that (partly) arrived since: this much belongs in the opening balances.
    'openingSen', case when b.status = 'approved' and app.ap_opening_part(p_shop, b) < b.total_sen then app.ap_opening_part(p_shop, b) else 0 end,
    'bookedOnStart', b.status = 'approved' and b.kind = 'bill' and app.books_before_start(p_shop, b.bill_date)
                       and app.ap_opening_part(p_shop, b) < b.total_sen)
$$;

create function app.ap_payment_json(p_shop uuid, p ap_payments) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  return jsonb_build_object('id', p.id, 'supplierId', p.supplier_id,
    'supplier', (select name from suppliers where shop_id = p_shop and id = p.supplier_id),
    'date', p.pay_date, 'method', p.method, 'reference', p.reference, 'note', p.note, 'totalSen', p.total_sen, 'status', p.status,
    'by', p.created_label, 'undoneReason', p.undone_reason,
    'bankName', (select name from bank_accounts where shop_id = p_shop and id = p.bank_account_id),
    'bills', coalesce((select jsonb_agg(jsonb_build_object('billId', a.ap_bill_id, 'number', b.number, 'amountSen', a.amount_sen)
                                        order by b.bill_date, b.number)
                         from ap_allocations a join ap_bills b on b.shop_id = p_shop and b.id = a.ap_bill_id
                        where a.shop_id = p_shop and a.ap_payment_id = p.id), '[]'));
end
$$;

-- What is owed to (positive) or by each supplier as the documents say, up to a day.
create function app.ap_documents(p_shop uuid, p_to date)
returns table (supplier_id uuid, doc_date date, sort_at timestamptz, doc_key text, what text, ref text, amount_sen bigint)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select b.supplier_id, b.bill_date, b.created_at, 'bill:' || b.id::text, b.kind, b.number,
         case b.kind when 'bill' then b.total_sen else -b.total_sen end
    from ap_bills b where b.shop_id = p_shop and b.status = 'approved' and b.bill_date <= p_to
  union all
  select p.supplier_id, p.pay_date, p.created_at, 'payment:' || p.id::text, p.method, p.reference, -p.total_sen
    from ap_payments p where p.shop_id = p_shop and p.status = 'done' and p.pay_date <= p_to
$$;

-- The "Check the books" line: money owed to suppliers in the ledger against the unpaid bills. Debts from before the books
-- started that are in the opening balances but were never entered as bills are counted too, and said so.
create function app.ap_check_row(p_shop uuid, p_to date) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_start date := (select start_date from books_settings where shop_id = p_shop);
  v_docs bigint;
  v_old bigint;
  v_opening bigint;
  v_missing bigint;
  v_books bigint;
begin
  select coalesce(sum(amount_sen), 0)::bigint, coalesce(sum(amount_sen) filter (where doc_date < v_start), 0)::bigint
    into v_docs, v_old from app.ap_documents(p_shop, p_to);
  select coalesce(sum(l.credit_sen - l.debit_sen), 0)::bigint into v_opening
    from journal_lines l join books_accounts a on a.shop_id = p_shop and a.id = l.account_id and a.system_key = 'payables'
   where l.shop_id = p_shop and l.entry_id = app.books_opening_entry(p_shop);
  -- A bill dated before the start but booked on it (goods arrived since) is not an opening debt.
  select v_old - coalesce(sum(b.total_sen - app.ap_opening_part(p_shop, b) - app.ap_prepaid(p_shop, b)), 0)::bigint into v_old
    from ap_bills b
   where b.shop_id = p_shop and b.kind = 'bill' and b.status = 'approved' and b.bill_date < v_start and b.bill_date <= p_to
     and p_to >= v_start;
  v_missing := greatest(v_opening - v_old, 0);
  v_books := -app.books_balance(p_shop, array['payables'], p_to);
  if v_docs + v_missing = 0 and v_books = 0 then
    return '[]';
  end if;
  return jsonb_build_array(jsonb_build_object('key', 'payables',
    'label', 'Money you owe suppliers: unpaid bills' || case when v_missing > 0 then
               ' (with RM ' || to_char(v_missing / 100.0, 'FM999999999990.00') || ' of old debts not yet entered as bills)' else '' end,
    'posSen', v_docs + v_missing, 'booksSen', v_books, 'diffSen', v_books - v_docs - v_missing, 'otherSen', 0, 'at', 'end'));
end
$$;

select app.patch_function_text('app.books_check(uuid, date, date)'::regprocedure,
  $find$  select coalesce(sum((select count(*) from app.books_pending($find$,
  $new$  v_rows := v_rows || app.ap_check_row(p_shop, p_to);
  select coalesce(sum((select count(*) from app.books_pending($new$);

select app.patch_function_text('public.bo_supplier_delete(uuid)'::regprocedure,
  $find$  delete from suppliers where shop_id = v_shop and id = p_id;$find$,
  $new$  if exists (select 1 from ap_bills where shop_id = v_shop and supplier_id = p_id)
     or exists (select 1 from ap_payments where shop_id = v_shop and supplier_id = p_id) then
    raise exception 'rejected: this supplier has bills; switch it off instead';
  end if;
  delete from suppliers where shop_id = v_shop and id = p_id;$new$);

create function app.ap_mask(p_no text) returns text
language sql immutable set search_path = pg_catalog
as $$
  select case when p_no = '' then '' else '****' || right(regexp_replace(p_no, '[^0-9A-Za-z]', '', 'g'), 4) end
$$;

-- ---------------------------------------------------------------------------
-- Reading
-- ---------------------------------------------------------------------------
create function public.bo_ap(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_json_checked boolean := app.check_json(p);
  v_shop uuid := app.active_shop_id();
  v_op text;
  v_full boolean;
  v_today date := app.books_day(now());
  v_from date;
  v_to date;
  v_offset integer := 0;
  v_status text;
  v_supplier uuid;
  b ap_bills;
  v_open bigint;
begin
  perform require_owner();
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  v_full := app.ap_can('bookkeeping');
  if not v_full then
    perform app.assert_bo_permission('purchasing');
  end if;
  v_op := p ->> 'op';
  v_supplier := app.po_uuid(p, 'supplier_id');

  if v_op = 'info' then
    return jsonb_build_object('available', app.books_available(v_shop), 'today', v_today,
      'setUp', exists (select 1 from books_settings where shop_id = v_shop),
      'isOwner', app.books_is_owner(v_shop), 'canApprove', v_full,
      'accounts', coalesce((select jsonb_agg(jsonb_build_object('id', a.id, 'code', a.code, 'name', a.name, 'systemKey', a.system_key)
                                             order by a.code)
                              from books_accounts a where a.shop_id = v_shop and app.ap_account_ok(a)), '[]'),
      'suppliers', coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name, 'active', s.active,
                 'registrationNo', s.registration_no, 'tin', s.tin, 'sstNo', s.sst_no, 'termsDays', s.payment_terms_days,
                 'bankName', coalesce(k.bank_name, ''), 'accountName', coalesce(k.account_name, ''),
                 'accountNoMasked', app.ap_mask(coalesce(k.account_no, '')),
                 'owedSen', case when v_full then coalesce((select sum(d.total_sen - d.settled_sen) filter (where d.kind = 'bill')
                                      - coalesce(sum(d.total_sen - d.settled_sen) filter (where d.kind = 'credit'), 0)
                                    from ap_bills d where d.shop_id = v_shop and d.supplier_id = s.id and d.status = 'approved'), 0)::bigint end)
                 order by lower(s.name), s.id)
                 from suppliers s left join supplier_banks k on k.shop_id = v_shop and k.supplier_id = s.id
                where s.shop_id = v_shop), '[]'));
  end if;

  if v_op = 'bank' then
    if not app.books_is_owner(v_shop) then
      raise exception 'rejected: only the shop owner can see the full account number';
    end if;
    return coalesce((select jsonb_build_object('bankName', bank_name, 'accountName', account_name, 'accountNo', account_no)
                       from supplier_banks where shop_id = v_shop and supplier_id = v_supplier),
                    jsonb_build_object('bankName', '', 'accountName', '', 'accountNo', ''));
  end if;

  if coalesce(jsonb_typeof(p -> 'offset'), 'null') <> 'null' then
    v_offset := least(app.books_amount(p, 'offset'), 10000000)::integer;
  end if;

  if v_op = 'list' then
    v_status := coalesce(p ->> 'status', 'all');
    if not v_full then
      v_status := 'draft';
    end if;
    return jsonb_build_object('rows', coalesce((
      select jsonb_agg(app.ap_bill_json(v_shop, x::ap_bills) order by x.bill_date desc, x.created_at desc)
        from (select * from ap_bills o where o.shop_id = v_shop
                 and (v_supplier is null or o.supplier_id = v_supplier)
                 and (v_status = 'all' or (v_status = 'draft' and o.status = 'draft')
                      or (v_status = 'unpaid' and o.status = 'approved' and o.kind = 'bill' and o.settled_sen < o.total_sen)
                      or (v_status = 'credit' and o.status = 'approved' and o.kind = 'credit' and o.settled_sen < o.total_sen))
               order by o.bill_date desc, o.created_at desc limit 101 offset v_offset) x), '[]'),
      'drafts', (select count(*) from ap_bills where shop_id = v_shop and status = 'draft'));
  end if;

  if v_op = 'bill' then
    select * into b from ap_bills where shop_id = v_shop and id = app.po_uuid(p, 'id');
    if not found or (not v_full and b.status <> 'draft') then
      raise exception 'rejected: no such bill';
    end if;
    return app.ap_bill_json(v_shop, b) || jsonb_build_object(
      'lines', coalesce((select jsonb_agg(jsonb_build_object('accountId', l.account_id, 'account', a.name,
                                 'amountSen', l.amount_sen, 'description', l.description) order by l.line_no)
                           from ap_bill_lines l join books_accounts a on a.shop_id = v_shop and a.id = l.account_id
                          where l.shop_id = v_shop and l.ap_bill_id = b.id), '[]'),
      'receiptIds', coalesce((select jsonb_agg(receipt_id) from ap_bill_receipts
                               where shop_id = v_shop and ap_bill_id = b.id and active), '[]'),
      'match', app.ap_match(v_shop, b),
      'duplicates', case when b.status = 'draft' then app.ap_duplicates(v_shop, b) else '[]'::jsonb end,
      'paid', coalesce((select jsonb_agg(jsonb_build_object('paymentId', a.ap_payment_id, 'creditId', a.ap_credit_id,
                               'billId', a.ap_bill_id, 'amountSen', a.amount_sen,
                               'date', coalesce(pm.pay_date, c.bill_date),
                               'how', coalesce(pm.method, 'credit'), 'number', coalesce(c.number, pm.reference)) order by a.created_at)
                          from ap_allocations a
                          left join ap_payments pm on pm.shop_id = v_shop and pm.id = a.ap_payment_id
                          left join ap_bills c on c.shop_id = v_shop and c.id = a.ap_credit_id
                         where a.shop_id = v_shop and a.active and (a.ap_bill_id = b.id or a.ap_credit_id = b.id)), '[]'));
  end if;

  -- Deliveries of this supplier's orders that no bill charges for yet (and the ones on this draft).
  if v_op = 'deliveries' then
    return jsonb_build_object('rows', coalesce((
      select jsonb_agg(jsonb_build_object('receiptId', r.id, 'poId', o.id, 'po', app.po_label(o.po_no), 'receiptNo', r.receipt_no,
               'date', app.books_day(r.received_at), 'totalSen', r.total_sen,
               'lines', (select jsonb_agg(jsonb_build_object('poLineId', l.po_line_id, 'description', pl.description,
                                  'soldBy', pl.sold_by, 'qty', l.qty, 'unitCostSen', l.unit_cost_sen,
                                  'orderedQty', pl.qty_ordered, 'orderCostSen', pl.unit_cost_sen) order by pl.line_no)
                           from purchase_receipt_lines l join purchase_order_lines pl on pl.shop_id = v_shop and pl.id = l.po_line_id
                          where l.shop_id = v_shop and l.receipt_id = r.id))
             order by r.received_at desc)
        from (select r.* from purchase_receipts r join purchase_orders o on o.shop_id = v_shop and o.id = r.po_id
               where r.shop_id = v_shop and o.supplier_id = v_supplier
                 and not exists (select 1 from ap_bill_receipts x where x.shop_id = v_shop and x.receipt_id = r.id and x.active
                                    and x.ap_bill_id is distinct from app.po_uuid(p, 'bill_id'))
               order by r.received_at desc limit 50) r
        join purchase_orders o on o.shop_id = v_shop and o.id = r.po_id), '[]'));
  end if;

  if not v_full then
    raise exception 'rejected: permission';
  end if;

  if v_op = 'due' then
    return jsonb_build_object('today', v_today,
      'bills', coalesce((select jsonb_agg(app.ap_bill_json(v_shop, x::ap_bills)
                                  || jsonb_build_object('daysLate', greatest(v_today - coalesce(x.due_date, x.bill_date), 0))
                                  order by coalesce(x.due_date, x.bill_date), x.bill_date)
                           from (select * from ap_bills where shop_id = v_shop and status = 'approved' and kind = 'bill'
                                    and settled_sen < total_sen order by coalesce(due_date, bill_date) limit 1000) x), '[]'),
      'aging', (select jsonb_build_object(
                  'notDueSen', coalesce(sum(o) filter (where late <= 0), 0), 'd30Sen', coalesce(sum(o) filter (where late between 1 and 30), 0),
                  'd60Sen', coalesce(sum(o) filter (where late between 31 and 60), 0),
                  'd90Sen', coalesce(sum(o) filter (where late between 61 and 90), 0), 'over90Sen', coalesce(sum(o) filter (where late > 90), 0),
                  'totalSen', coalesce(sum(o), 0))
                  from (select total_sen - settled_sen as o, v_today - coalesce(due_date, bill_date) as late from ap_bills
                         where shop_id = v_shop and status = 'approved' and kind = 'bill' and settled_sen < total_sen) q),
      'unusedCreditSen', (select coalesce(sum(total_sen - settled_sen), 0) from ap_bills
                           where shop_id = v_shop and status = 'approved' and kind = 'credit'));
  end if;

  if v_op = 'payments' then
    return jsonb_build_object('rows', coalesce((
      select jsonb_agg(app.ap_payment_json(v_shop, x::ap_payments) order by x.pay_date desc, x.created_at desc)
        from (select * from ap_payments where shop_id = v_shop and (v_supplier is null or supplier_id = v_supplier)
               order by pay_date desc, created_at desc limit 101 offset v_offset) x), '[]'));
  end if;

  if v_op = 'statement' then
    v_from := app.books_date(p, 'from');
    v_to := app.books_date(p, 'to');
    if v_to < v_from or v_supplier is null or not exists (select 1 from suppliers where shop_id = v_shop and id = v_supplier) then
      raise exception 'rejected: bad payload';
    end if;
    select coalesce(sum(amount_sen), 0)::bigint into v_open from app.ap_documents(v_shop, v_from - 1) d where d.supplier_id = v_supplier;
    return jsonb_build_object('from', v_from, 'to', v_to, 'openingSen', v_open,
      'closingSen', (select coalesce(sum(amount_sen), 0)::bigint from app.ap_documents(v_shop, v_to) d where d.supplier_id = v_supplier),
      'rows', coalesce((
        select jsonb_agg(jsonb_build_object('key', x.doc_key, 'date', x.doc_date, 'what', x.what, 'ref', x.ref, 'amountSen', x.amount_sen,
                 'balanceSen', v_open + x.run, 'ticked', exists (select 1 from ap_ticks t where t.shop_id = v_shop and t.doc_key = x.doc_key))
               order by x.n)
          from (select d.*, sum(d.amount_sen) over w as run, row_number() over w as n
                  from app.ap_documents(v_shop, v_to) d where d.supplier_id = v_supplier and d.doc_date >= v_from
                window w as (order by d.doc_date, d.sort_at, d.doc_key)) x), '[]'));
  end if;
  raise exception 'rejected: bad payload';
end
$$;

-- ---------------------------------------------------------------------------
-- Changing
-- ---------------------------------------------------------------------------
-- A draft's contents, checked. Used by the back office; the counter's drafts have no lines.
create function app.ap_save_draft(p_shop uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_id uuid := app.po_uuid(p, 'id');
  v_req text := app.po_text(p, 'request_id', 80, v_id is null);
  v_hash text := md5(p::text);
  v_kind text := coalesce(p ->> 'kind', 'bill');
  v_supplier uuid := app.po_uuid(p, 'supplier_id');
  v_date date := app.books_date(p, 'date');
  v_due date;
  v_total bigint := app.books_amount(p, 'total_sen');
  v_sst bigint := app.books_amount(p, 'sst_sen');
  v_po uuid := app.po_uuid(p, 'po_id');
  v_today date := app.books_day(now());
  b ap_bills;
  l jsonb;
  v_i integer := 0;
  v_account books_accounts;
  v_receipt uuid;
  v_amount bigint;
begin
  if v_kind not in ('bill', 'credit') then
    raise exception 'rejected: bad payload';
  end if;
  if v_id is not null then
    select * into b from ap_bills where shop_id = p_shop and id = v_id for update;
    if not found then
      raise exception 'rejected: no such bill';
    end if;
    if b.status <> 'draft' then
      raise exception 'rejected: an approved bill cannot be changed, only cancelled';
    end if;
    if app.po_int(p, 'version', 1, 1000000000, b.version) <> b.version then
      raise exception 'rejected: someone else changed this bill; open it again';
    end if;
    v_kind := b.kind;
  else
    select * into b from ap_bills where shop_id = p_shop and request_id = v_req;
    if found then
      if b.request_hash <> v_hash then
        raise exception 'rejected: request id reused';
      end if;
      return jsonb_build_object('id', b.id, 'duplicates', app.ap_duplicates(p_shop, b));
    end if;
  end if;
  if v_date > v_today then
    raise exception 'rejected: the bill date cannot be in the future';
  end if;
  if v_sst > v_total then
    raise exception 'rejected: the SST cannot be more than the total';
  end if;
  if v_supplier is not null and not exists (select 1 from suppliers where shop_id = p_shop and id = v_supplier) then
    raise exception 'rejected: unknown supplier';
  end if;
  if v_po is not null and not exists (select 1 from purchase_orders where shop_id = p_shop and id = v_po and supplier_id = v_supplier) then
    raise exception 'rejected: that order is not from this supplier';
  end if;
  if coalesce(jsonb_typeof(p -> 'due_date'), 'null') <> 'null' then
    v_due := app.books_date(p, 'due_date');
    if v_due < v_date then
      raise exception 'rejected: the due date is before the bill date';
    end if;
  elsif v_kind = 'bill' then
    v_due := v_date + coalesce((select payment_terms_days from suppliers where shop_id = p_shop and id = v_supplier), 0);
  end if;

  if b.id is null then
    insert into ap_bills (shop_id, kind, supplier_id, supplier_name, number, bill_date, due_date, total_sen, sst_sen, einvoice_uuid,
                          note, po_id, request_id, request_hash, entered_user, entered_label)
    values (p_shop, v_kind, v_supplier, app.po_text(p, 'supplier_name', 120), app.po_text(p, 'number', 60), v_date, v_due, v_total,
            v_sst, app.po_text(p, 'einvoice_uuid', 60), app.po_text(p, 'note', 500), v_po, v_req, v_hash, auth.uid(), app.user_label())
    returning * into b;
  else
    update ap_bills set supplier_id = v_supplier, supplier_name = app.po_text(p, 'supplier_name', 120),
           number = app.po_text(p, 'number', 60), bill_date = v_date, due_date = v_due, total_sen = v_total, sst_sen = v_sst,
           einvoice_uuid = app.po_text(p, 'einvoice_uuid', 60), note = app.po_text(p, 'note', 500), po_id = v_po,
           edited_user = auth.uid(), version = version + 1, updated_at = now()
     where shop_id = p_shop and id = b.id returning * into b;
  end if;

  delete from ap_bill_lines where shop_id = p_shop and ap_bill_id = b.id;
  delete from ap_bill_items where shop_id = p_shop and ap_bill_id = b.id;
  delete from ap_bill_receipts where shop_id = p_shop and ap_bill_id = b.id;

  if coalesce(jsonb_typeof(p -> 'lines'), 'null') <> 'null' then
    if jsonb_typeof(p -> 'lines') <> 'array' or jsonb_array_length(p -> 'lines') > 100 then
      raise exception 'rejected: bad payload';
    end if;
    for l in select value from jsonb_array_elements(p -> 'lines') loop
      v_i := v_i + 1;
      select * into v_account from books_accounts where shop_id = p_shop and id = app.po_uuid(l, 'account_id');
      if not found or not app.ap_account_ok(v_account) then
        raise exception 'rejected: choose what the money was for';
      end if;
      v_amount := app.books_amount(l, 'amount_sen');
      if v_amount <= 0 then
        raise exception 'rejected: bad amount';
      end if;
      insert into ap_bill_lines (shop_id, ap_bill_id, line_no, account_id, description, amount_sen)
      values (p_shop, b.id, v_i, v_account.id, app.po_text(l, 'description', 200), v_amount);
    end loop;
  end if;

  if coalesce(jsonb_typeof(p -> 'receipt_ids'), 'null') <> 'null' then
    if jsonb_typeof(p -> 'receipt_ids') <> 'array' or jsonb_array_length(p -> 'receipt_ids') > 50 then
      raise exception 'rejected: bad payload';
    end if;
    if b.kind = 'credit' and jsonb_array_length(p -> 'receipt_ids') > 0 then
      raise exception 'rejected: a credit note is not matched to deliveries';
    end if;
    for l in select distinct value from jsonb_array_elements(p -> 'receipt_ids') loop
      v_receipt := app.po_uuid(jsonb_build_object('r', l), 'r');
      select r.total_sen into v_amount from purchase_receipts r join purchase_orders o on o.shop_id = p_shop and o.id = r.po_id
       where r.shop_id = p_shop and r.id = v_receipt and o.supplier_id = b.supplier_id;
      if not found then
        raise exception 'rejected: that delivery is not from this supplier';
      end if;
      begin
        insert into ap_bill_receipts (shop_id, ap_bill_id, receipt_id, amount_sen) values (p_shop, b.id, v_receipt, v_amount);
      exception when unique_violation then
        raise exception 'rejected: that delivery is already on another bill';
      end;
    end loop;
  end if;

  if coalesce(jsonb_typeof(p -> 'items'), 'null') <> 'null' then
    if jsonb_typeof(p -> 'items') <> 'array' or jsonb_array_length(p -> 'items') > 500 then
      raise exception 'rejected: bad payload';
    end if;
    for l in select value from jsonb_array_elements(p -> 'items') loop
      if not exists (select 1 from purchase_receipt_lines rl
                       join ap_bill_receipts r on r.shop_id = p_shop and r.receipt_id = rl.receipt_id and r.ap_bill_id = b.id
                      where rl.shop_id = p_shop and rl.po_line_id = app.po_uuid(l, 'po_line_id')) then
        raise exception 'rejected: that item is not in the chosen deliveries';
      end if;
      begin
        insert into ap_bill_items (shop_id, ap_bill_id, po_line_id, qty, unit_cost_sen)
        values (p_shop, b.id, app.po_uuid(l, 'po_line_id'), app.po_int(l, 'qty', 0, 10000000), app.po_int(l, 'unit_cost_sen', 0, 100000000));
      exception when unique_violation then
        raise exception 'rejected: an item is listed twice';
      end;
    end loop;
  end if;

  perform app.audit_write(p_shop, case when v_id is null then 'ap.draft' else 'ap.edit' end, 'ap_bill', b.id::text, null,
    jsonb_build_object('kind', b.kind, 'number', b.number, 'total_sen', b.total_sen, 'date', b.bill_date));
  return jsonb_build_object('id', b.id, 'duplicates', app.ap_duplicates(p_shop, b));
end
$$;

-- Puts a credit note (or a payment) against bills: [{ap_bill_id, amount_sen}], in id order so two callers cannot deadlock.
create function app.ap_allocate(p_shop uuid, p_list jsonb, p_payment uuid, p_credit uuid, p_day date) returns bigint
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  l record;
  b ap_bills;
  v_total bigint := 0;
begin
  if jsonb_typeof(p_list) is distinct from 'array' or jsonb_array_length(p_list) not between 1 and 100 then
    raise exception 'rejected: choose which bills';
  end if;
  for l in select app.po_uuid(x, 'ap_bill_id') as id, app.books_amount(x, 'amount_sen') as sen
             from jsonb_array_elements(p_list) x order by 1 loop
    select * into b from ap_bills where shop_id = p_shop and id = l.id for update;
    if not found or b.kind <> 'bill' or b.status <> 'approved' then
      raise exception 'rejected: that bill is not waiting for payment';
    end if;
    if l.sen <= 0 then
      raise exception 'rejected: bad amount';
    end if;
    if l.sen > b.total_sen - b.settled_sen then
      raise exception 'rejected: that is more than is still owed on bill %', coalesce(nullif(b.number, ''), to_char(b.bill_date, 'DD/MM/YYYY'));
    end if;
    if p_day is not null and p_day < b.bill_date then
      raise exception 'rejected: the payment date is before the bill date';
    end if;
    insert into ap_allocations (shop_id, ap_bill_id, ap_payment_id, ap_credit_id, amount_sen)
    values (p_shop, b.id, p_payment, p_credit, l.sen);
    v_total := v_total + l.sen;
  end loop;
  return v_total;
end
$$;

create function public.bo_ap_write(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_json_checked boolean := app.check_json(p);
  v_shop uuid := app.active_shop_id();
  v_op text;
  v_full boolean;
  v_owner boolean;
  v_today date := app.books_day(now());
  b ap_bills;
  pm ap_payments;
  v_match jsonb;
  v_dups jsonb;
  v_reason text;
  v_self boolean;
  v_req text;
  v_hash text;
  v_method text;
  v_day date;
  v_supplier uuid;
  v_total bigint;
  v_lines bigint;
  v_id uuid;
  v_key text;
  v_no text;
  v_old jsonb;
  v_bank uuid;
  v_line record;
  v_after text;
begin
  perform require_owner();
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  v_op := p ->> 'op';
  if v_op is null or v_op not in ('supplier_details', 'supplier_bank', 'save', 'discard', 'approve', 'cancel', 'pay', 'undo_payment',
                                  'apply_credit', 'tick') then
    raise exception 'rejected: bad payload';
  end if;
  v_full := app.ap_can('bookkeeping');
  if v_op in ('supplier_details', 'save', 'discard') then
    if not v_full then
      perform app.assert_bo_permission('purchasing');
    end if;
  else
    perform app.assert_bo_permission('bookkeeping');
  end if;
  v_owner := app.books_is_owner(v_shop);
  perform app.assert_shop_writable(v_shop);
  if not app.books_available(v_shop) then
    raise exception 'rejected: bookkeeping is not part of this shop''s plan';
  end if;
  -- The order every call takes its locks in: customer accounts (7420005), then the books (7420004), then rows (bills,
  -- cash-outs, shifts, expenses), then the photo count (7420006). These ops lock rows and then post, so the books come first.
  if v_op not in ('supplier_details', 'supplier_bank', 'tick') then
    perform app.books_lock(v_shop);
  end if;

  if v_op in ('supplier_details', 'supplier_bank') then
    v_supplier := app.po_uuid(p, 'supplier_id');
    perform 1 from suppliers where shop_id = v_shop and id = v_supplier for update;
    if not found then
      raise exception 'rejected: unknown supplier';
    end if;
    if v_op = 'supplier_details' then
      if app.po_int(p, 'terms_days', 0, 60, 0) not in (0, 7, 14, 30, 60) then
        raise exception 'rejected: bad payment terms';
      end if;
      update suppliers set registration_no = app.po_text(p, 'registration_no', 40), tin = app.po_text(p, 'tin', 30),
             sst_no = app.po_text(p, 'sst_no', 30), payment_terms_days = app.po_int(p, 'terms_days', 0, 60, 0), updated_at = now()
       where shop_id = v_shop and id = v_supplier;
      perform app.audit_write(v_shop, 'ap.supplier_details', 'supplier', v_supplier::text, null, p - 'op');
    else
      if not v_owner then
        raise exception 'rejected: only the shop owner can change bank details';
      end if;
      v_no := app.po_text(p, 'account_no', 40);
      if v_no !~ '^[0-9A-Za-z -]*$' then
        raise exception 'rejected: an account number has only digits, letters, spaces and dashes';
      end if;
      select jsonb_build_object('bank', bank_name, 'account', app.ap_mask(account_no)) into v_old
        from supplier_banks where shop_id = v_shop and supplier_id = v_supplier;
      insert into supplier_banks (shop_id, supplier_id, bank_name, account_name, account_no)
      values (v_shop, v_supplier, app.po_text(p, 'bank_name', 80), app.po_text(p, 'account_name', 120), v_no)
      on conflict (shop_id, supplier_id) do update set bank_name = excluded.bank_name, account_name = excluded.account_name,
        account_no = excluded.account_no, updated_at = now();
      perform app.audit_write(v_shop, 'ap.supplier_bank', 'supplier', v_supplier::text, v_old,
        jsonb_build_object('bank', app.po_text(p, 'bank_name', 80), 'account', app.ap_mask(v_no)));
    end if;
    return jsonb_build_object('id', v_supplier);
  end if;

  if not exists (select 1 from books_settings where shop_id = v_shop) then
    raise exception 'rejected: start bookkeeping first';
  end if;
  -- One change to the shop's bills at a time: duplicate checks and approvals see each other.
  perform app.books_lock(v_shop);

  if v_op = 'save' then
    return app.ap_save_draft(v_shop, p - 'op');
  end if;

  if v_op in ('discard', 'approve', 'cancel', 'apply_credit') then
    select * into b from ap_bills where shop_id = v_shop and id = app.po_uuid(p, 'id') for update;
    if not found then
      -- A repeated discard finds nothing: that is what was asked.
      if v_op = 'discard' then
        return jsonb_build_object('ok', true);
      end if;
      raise exception 'rejected: no such bill';
    end if;
  end if;

  if v_op = 'discard' then
    if b.status <> 'draft' then
      raise exception 'rejected: an approved bill is cancelled, never deleted';
    end if;
    perform app.ap_drop_photos(v_shop, b.id);
    delete from ap_bill_lines where shop_id = v_shop and ap_bill_id = b.id;
    delete from ap_bill_items where shop_id = v_shop and ap_bill_id = b.id;
    delete from ap_bill_receipts where shop_id = v_shop and ap_bill_id = b.id;
    delete from ap_bills where shop_id = v_shop and id = b.id;
    perform app.audit_write(v_shop, 'ap.discard', 'ap_bill', b.id::text,
      jsonb_build_object('number', b.number, 'total_sen', b.total_sen, 'entered_by', b.entered_label), null);
    return jsonb_build_object('ok', true);
  end if;

  if v_op = 'approve' then
    if b.status = 'approved' then
      return jsonb_build_object('id', b.id, 'selfApproved', b.self_approved);
    end if;
    if b.status <> 'draft' then
      raise exception 'rejected: that bill was cancelled';
    end if;
    if app.po_int(p, 'version', 1, 1000000000, b.version) <> b.version then
      raise exception 'rejected: someone else changed this bill; open it again';
    end if;
    v_self := coalesce(b.entered_user = auth.uid() or b.edited_user = auth.uid(), false);
    if v_self and not v_owner then
      raise exception 'rejected: you entered this bill, so another manager or the owner must approve it';
    end if;
    if v_self and coalesce(p -> 'confirm_own', 'false') <> 'true'::jsonb then
      raise exception 'rejected: you entered this bill yourself; tick that you checked it against the paper';
    end if;
    if b.supplier_id is null then
      raise exception 'rejected: choose the supplier first';
    end if;
    if b.total_sen <= 0 then
      raise exception 'rejected: enter the total first';
    end if;
    select coalesce(sum(amount_sen), 0)::bigint into v_lines from ap_bill_lines where shop_id = v_shop and ap_bill_id = b.id;
    if not exists (select 1 from ap_bill_receipts where shop_id = v_shop and ap_bill_id = b.id and active) then
      if v_lines <> b.total_sen then
        raise exception 'rejected: say what the whole total was for';
      end if;
    else
      v_match := app.ap_match(v_shop, b);
      if (v_match -> 'differs') = 'true'::jsonb and coalesce(p -> 'confirm_difference', 'false') <> 'true'::jsonb then
        raise exception 'rejected: the bill differs from what was ordered or received; check it and confirm';
      end if;
    end if;
    v_dups := app.ap_duplicates(v_shop, b);
    if jsonb_array_length(v_dups) > 0 and coalesce(p -> 'confirm_duplicate', 'false') <> 'true'::jsonb then
      raise exception 'rejected: this looks like a bill already entered; check it and confirm';
    end if;
    if app.ap_writes_opening(v_shop, b) then
      perform app.books_equity_gate(v_shop);
    end if;
    update ap_bills set status = 'approved', approved_user = auth.uid(), approved_label = app.user_label(), approved_at = now(),
           self_approved = v_self, photos_at_approval = app.ap_photo_check(v_shop, b.id), version = version + 1, updated_at = now()
     where shop_id = v_shop and id = b.id;
    if b.kind = 'credit' and coalesce(jsonb_typeof(p -> 'apply'), 'null') <> 'null' and p -> 'apply' <> '[]'::jsonb then
      perform app.ap_allocate(v_shop, p -> 'apply', null, b.id, null);
      perform app.ap_gate_credit(v_shop, b);
      perform app.ap_redo_predated(v_shop, array(select ap_bill_id from ap_allocations where shop_id = v_shop and ap_credit_id = b.id));
    end if;
    perform app.audit_write(v_shop, 'ap.approve', 'ap_bill', b.id::text, null,
      jsonb_build_object('number', b.number, 'total_sen', b.total_sen, 'self_approved', v_self, 'entered_by', b.entered_label,
                         'difference_confirmed', coalesce((v_match ->> 'differs')::boolean, false),
                         'duplicate_confirmed', jsonb_array_length(v_dups) > 0));
    perform app.books_try_post(v_shop, case b.kind when 'bill' then 'ap_bill' else 'ap_credit' end, b.id::text);
    return jsonb_build_object('id', b.id, 'selfApproved', v_self);
  end if;

  if v_op = 'apply_credit' then
    if b.kind <> 'credit' or b.status <> 'approved' then
      raise exception 'rejected: that credit note cannot be used';
    end if;
    -- A repeat is recognised by the request id written in the audit row.
    v_req := app.po_text(p, 'request_id', 80, true);
    if exists (select 1 from audit_log where shop_id = v_shop and action = 'ap.apply_credit' and entity_id = b.id::text
                  and after ->> 'request_id' = v_req) then
      return jsonb_build_object('id', b.id);
    end if;
    if (select coalesce(sum(app.books_amount(x, 'amount_sen')), 0) from jsonb_array_elements(p -> 'apply') x) > b.total_sen - b.settled_sen then
      raise exception 'rejected: that is more than is left on the credit note';
    end if;
    v_total := app.ap_allocate(v_shop, p -> 'apply', null, b.id, null);
    perform app.ap_gate_credit(v_shop, b);
    perform app.ap_redo_predated(v_shop, array(select ap_bill_id from ap_allocations where shop_id = v_shop and ap_credit_id = b.id));
    perform app.audit_write(v_shop, 'ap.apply_credit', 'ap_bill', b.id::text, null,
      jsonb_build_object('request_id', v_req, 'total_sen', v_total));
    return jsonb_build_object('id', b.id);
  end if;

  if v_op = 'cancel' then
    if b.status = 'cancelled' then
      return jsonb_build_object('id', b.id);
    end if;
    if b.status <> 'approved' then
      raise exception 'rejected: a draft is thrown away, not cancelled';
    end if;
    v_reason := app.po_text(p, 'reason', 300, true);
    if b.kind = 'bill' and b.settled_sen > 0 then
      raise exception 'rejected: undo its payments and credit notes first';
    end if;
    if app.ap_writes_opening(v_shop, b) then
      perform app.books_equity_gate(v_shop);
    end if;
    perform app.ap_gate_credit(v_shop, b);
    update ap_allocations set active = false where shop_id = v_shop and ap_credit_id = b.id and active;
    update ap_bill_receipts set active = false where shop_id = v_shop and ap_bill_id = b.id and active;
    update ap_bills set status = 'cancelled', cancelled_user = auth.uid(), cancelled_label = app.user_label(), cancelled_at = now(),
           cancel_reason = v_reason, version = version + 1, updated_at = now()
     where shop_id = v_shop and id = b.id;
    v_key := case b.kind when 'bill' then 'ap_bill' else 'ap_credit' end;
    perform app.books_reverse_source(v_shop, v_key, b.id::text, 'Cancelled: ' || v_reason);
    if b.kind = 'credit' then
      perform app.ap_redo_predated(v_shop, array(select ap_bill_id from ap_allocations where shop_id = v_shop and ap_credit_id = b.id));
    end if;
    delete from books_errors where shop_id = v_shop and source_type = v_key and source_id = b.id::text;
    perform app.audit_write(v_shop, 'ap.cancel', 'ap_bill', b.id::text, jsonb_build_object('total_sen', b.total_sen),
      jsonb_build_object('reason', v_reason));
    return jsonb_build_object('id', b.id);
  end if;

  if v_op = 'pay' then
    v_req := app.po_text(p, 'request_id', 80, true);
    v_hash := md5(p::text);
    select * into pm from ap_payments where shop_id = v_shop and request_id = v_req;
    if found then
      if pm.request_hash <> v_hash then
        raise exception 'rejected: request id reused';
      end if;
      return jsonb_build_object('id', pm.id);
    end if;
    v_method := p ->> 'method';
    if v_method is null or v_method not in ('cash_drawer', 'bank', 'cheque') then
      raise exception 'rejected: choose how it was paid';
    end if;
    v_supplier := app.po_uuid(p, 'supplier_id');
    if not exists (select 1 from suppliers where shop_id = v_shop and id = v_supplier) then
      raise exception 'rejected: unknown supplier';
    end if;
    select coalesce(sum(app.books_amount(x, 'amount_sen')), 0)::bigint into v_total
      from jsonb_array_elements(case when jsonb_typeof(p -> 'allocations') = 'array' then p -> 'allocations' else '[]' end) x;
    if v_total <= 0 then
      raise exception 'rejected: choose which bills';
    end if;
    -- Recorded from a line of a bank statement: that line says the day, the amount and the account.
    select * into v_line from app.b5_paying_line(v_shop, p);
    if v_line.id is not null then
      if v_method = 'cash_drawer' then
        raise exception 'rejected: a line of a bank statement was paid from the bank';
      end if;
      if v_line.amount_sen <> -v_total then
        raise exception 'rejected: the amount must be the same as on the statement';
      end if;
      v_day := v_line.line_date;
      v_bank := v_line.bank_account_id;
    elsif v_method = 'cash_drawer' then
      v_day := app.books_date(p, 'date');
      v_after := nullif(app.po_text(p, 'after_shift_id', 100), '');
      if v_after is not null and v_day < app.books_after(v_shop, v_after, v_total, v_day) then
        raise exception 'rejected: the date is before that shift closed';
      end if;
    else
      v_day := app.books_date(p, 'date');
      v_bank := app.b5_active_bank(v_shop, p, 'bank_account_id');
    end if;
    if v_day > v_today then
      raise exception 'rejected: the payment date cannot be in the future';
    end if;
    insert into ap_payments (shop_id, supplier_id, pay_date, method, reference, note, total_sen, after_shift_id,
                             bank_account_id, request_id, request_hash, created_user, created_label)
    values (v_shop, v_supplier, v_day, v_method, app.po_text(p, 'reference', 80), app.po_text(p, 'note', 300), v_total, v_after,
            v_bank, v_req, v_hash, auth.uid(), app.user_label())
    returning id into v_id;
    -- Money paid before the books started comes out of the opening balances.
    if app.books_before_start(v_shop, v_day) then
      perform app.books_equity_gate(v_shop);
    end if;
    if v_method = 'cash_drawer' and v_after is null then
      perform app.books_link(v_shop, 'ap_payment', v_id, p -> 'link');
    end if;
    perform app.ap_allocate(v_shop, p -> 'allocations', v_id, null, v_day);
    if app.books_before_start(v_shop, v_day) then
      perform app.ap_redo_predated(v_shop, array(select ap_bill_id from ap_allocations where shop_id = v_shop and ap_payment_id = v_id));
    end if;
    perform app.audit_write(v_shop, 'ap.pay', 'ap_payment', v_id::text, null,
      jsonb_build_object('supplier', v_supplier, 'total_sen', v_total, 'method', v_method, 'date', v_day));
    if v_line.id is not null then
      perform app.b5_match_paid(v_shop, v_line.id, 'ap_payment', v_id);
    else
      perform app.books_try_post(v_shop, 'ap_payment', v_id::text);
    end if;
    return jsonb_build_object('id', v_id);
  end if;

  if v_op = 'undo_payment' then
    select * into pm from ap_payments where shop_id = v_shop and id = app.po_uuid(p, 'id') for update;
    if not found then
      raise exception 'rejected: no such payment';
    end if;
    if pm.status = 'undone' then
      return jsonb_build_object('id', pm.id);
    end if;
    v_reason := app.po_text(p, 'reason', 300, true);
    if app.books_before_start(v_shop, pm.pay_date) then
      perform app.books_equity_gate(v_shop);
    end if;
    update ap_allocations set active = false where shop_id = v_shop and ap_payment_id = pm.id and active;
    update ap_payments set status = 'undone', undone_user = auth.uid(), undone_label = app.user_label(), undone_at = now(),
           undone_reason = v_reason where shop_id = v_shop and id = pm.id;
    perform app.books_reverse_source(v_shop, 'ap_payment', pm.id::text, 'Payment undone: ' || v_reason);
    if app.books_before_start(v_shop, pm.pay_date) then
      perform app.ap_redo_predated(v_shop, array(select ap_bill_id from ap_allocations where shop_id = v_shop and ap_payment_id = pm.id));
    end if;
    delete from books_errors where shop_id = v_shop and source_type = 'ap_payment' and source_id = pm.id::text;
    perform app.audit_write(v_shop, 'ap.undo_payment', 'ap_payment', pm.id::text, jsonb_build_object('total_sen', pm.total_sen),
      jsonb_build_object('reason', v_reason));
    return jsonb_build_object('id', pm.id);
  end if;

  -- tick
  v_key := app.po_text(p, 'key', 60, true);
  if v_key !~ '^(bill|payment):[0-9a-f-]{36}$' or not exists (select 1 from app.ap_documents(v_shop, date '2100-01-01') d where d.doc_key = v_key) then
    raise exception 'rejected: bad payload';
  end if;
  if coalesce(p -> 'ticked', 'false') = 'true'::jsonb then
    insert into ap_ticks (shop_id, doc_key, ticked_label) values (v_shop, v_key, app.user_label()) on conflict (shop_id, doc_key) do nothing;
  else
    delete from ap_ticks where shop_id = v_shop and doc_key = v_key;
  end if;
  perform app.audit_write(v_shop, 'ap.tick', 'ap_statement', v_key, null, jsonb_build_object('ticked', p -> 'ticked'));
  return jsonb_build_object('key', v_key);
end
$$;

revoke all on function app.books_pending_ap_bill(uuid, date), app.books_pending_ap_credit(uuid, date),
  app.books_pending_ap_payment(uuid, date), app.books_post_ap_bill(uuid, text), app.books_post_ap_credit(uuid, text),
  app.books_post_ap_payment(uuid, text), app.ap_writes_opening(uuid, ap_bills), app.ap_gate_credit(uuid, ap_bills), app.ap_opening_part(uuid, ap_bills),
  app.ap_prepaid(uuid, ap_bills), app.ap_redo_predated(uuid, uuid[]), app.ap_can(text), app.ap_account_ok(books_accounts),
  app.ap_photo_check(uuid, uuid), app.ap_drop_photos(uuid, uuid), app.ap_duplicates(uuid, ap_bills), app.ap_match(uuid, ap_bills),
  app.ap_bill_json(uuid, ap_bills), app.ap_payment_json(uuid, ap_payments), app.ap_documents(uuid, date), app.ap_check_row(uuid, date),
  app.ap_mask(text), app.ap_save_draft(uuid, jsonb), app.ap_allocate(uuid, jsonb, uuid, uuid, date)
  from public, anon, authenticated;
revoke all on function public.bo_ap(jsonb), public.bo_ap_write(jsonb) from public, anon, authenticated;
grant execute on function public.bo_ap(jsonb), public.bo_ap_write(jsonb) to authenticated;

select app.apply_permission_gates();
