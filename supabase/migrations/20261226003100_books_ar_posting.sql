-- Bookkeeping, part 2: what customers owe on a day, and what each document books. In a line, a positive amount is a
-- debit and a negative one a credit.

-- ---------------------------------------------------------------------------
-- What was owed, invoice by invoice, at the end of a day (dates of the documents, not of typing them in).
-- ---------------------------------------------------------------------------
create function app.ar_owed(p_shop uuid, p_to date)
returns table (invoice_id uuid, customer_id uuid, seq integer, issue_date date, due_date date, total_sen bigint, owed_sen bigint)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select i.id, i.ar_customer_id, i.seq, i.issue_date, i.due_date, i.total_sen,
         i.total_sen
         - coalesce((select sum(a.sen) from ar_allocations a where a.shop_id = p_shop and a.ar_invoice_id = i.id and a.alloc_date <= p_to
                       and (a.undone_date is null or a.undone_date > p_to)), 0)::bigint
         - coalesce((select sum(c.total_sen) from ar_credit_notes c
                      where c.shop_id = p_shop and c.ar_invoice_id = i.id and c.note_date <= p_to), 0)::bigint
         - coalesce((select sum(w.sen) from ar_writeoffs w where w.shop_id = p_shop and w.ar_invoice_id = i.id and w.writeoff_date <= p_to
                       and (w.undone_date is null or w.undone_date > p_to)), 0)::bigint
    from ar_invoices i
   where i.shop_id = p_shop and i.status <> 'draft' and i.issue_date <= p_to
$$;

-- Money paid in advance (not set against any invoice) at the end of a day.
create function app.ar_advance(p_shop uuid, p_customer uuid, p_to date) returns bigint
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(sum(r.amount_sen
           - coalesce((select sum(a.sen) from ar_allocations a where a.shop_id = p_shop and a.ar_receipt_id = r.id and a.alloc_date <= p_to
                         and (a.undone_date is null or a.undone_date > p_to)), 0)), 0)::bigint
    from ar_receipts r
   where r.shop_id = p_shop and (p_customer is null or r.ar_customer_id = p_customer) and r.receipt_date <= p_to
     and (r.cancelled_date is null or r.cancelled_date > p_to)
$$;

-- The account in the books for that money: the chosen bank account for a transfer or cheque.
create function app.ar_money_account(p_shop uuid, p_method text, p_bank uuid) returns uuid
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  return app.b5_account(p_shop, case when app.ar_money_key(p_method) = 'bank' then app.b5_bank_key(p_shop, p_bank)
                                     else app.ar_money_key(p_method) end);
end
$$;

-- Where a payment's money is in the books. Cash kept apart from the till is petty cash.
create function app.ar_receipt_account(p_shop uuid, r ar_receipts) returns uuid
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if r.method = 'cash' then
    return app.b5_account(p_shop, case when r.kept_apart then 'petty_cash'
                                       else app.books_drawer_key(p_shop, r.receipt_date, r.after_shift_id) end);
  end if;
  return app.ar_money_account(p_shop, r.method, r.bank_account_id);
end
$$;

create function app.ar_label(p_prefix text, p_no integer) returns text
language sql immutable set search_path = pg_catalog
as $$
  select p_prefix || '-' || case when p_no < 1000000 then lpad(p_no::text, 6, '0') else p_no::text end
$$;

create function app.ar_money_key(p_method text) returns text
language sql immutable set search_path = pg_catalog
as $$
  select case p_method when 'cash' then 'cash' when 'card' then 'card_clearing' when 'ewallet' then 'ewallet_clearing' else 'bank' end
$$;

-- Where a receipt's money is held until it is set against an invoice. Money received before the books started is already
-- inside the opening balances, which have no line for advances, so it comes out of the opening difference.
create function app.ar_held_key(p_shop uuid, p_receipt_date date) returns text
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select case when p_receipt_date >= (select start_date from books_settings where shop_id = p_shop)
              then 'customer_advances' else 'opening_difference' end
$$;

insert into app.books_sources (source_type, ord) values
  ('ar_invoice', 200), ('ar_receipt', 210), ('ar_alloc', 220), ('ar_credit_note', 230), ('ar_writeoff', 240),
  ('ar_alloc_undo', 250), ('ar_receipt_undo', 260), ('ar_writeoff_undo', 270);

create function app.books_pending_ar_invoice(p_shop uuid, p_from date) returns table (source_id text, source_date date)
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select i.id::text, i.issue_date from ar_invoices i where i.shop_id = p_shop and i.status <> 'draft' and i.issue_date >= p_from
$$;

create function app.books_post_ar_invoice(p_shop uuid, p_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  i ar_invoices;
begin
  select * into i from ar_invoices where shop_id = p_shop and id = p_id::uuid;
  if not found or i.status = 'draft' then
    return;
  end if;
  perform app.books_seed_accounts(p_shop);
  perform app.books_put(p_shop, i.issue_date, 'ar_invoice', p_id, 'Invoice ' || app.ar_label('INV', i.seq), jsonb_build_array(
    app.books_line('receivables', i.total_sen), app.books_line('sales', -i.subtotal_sen), app.books_line('sst', -i.sst_sen)));
end
$$;

create function app.books_pending_ar_receipt(p_shop uuid, p_from date) returns table (source_id text, source_date date)
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select r.id::text, r.receipt_date from ar_receipts r where r.shop_id = p_shop and r.receipt_date >= p_from
$$;

create function app.books_post_ar_receipt(p_shop uuid, p_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  r ar_receipts;
begin
  select * into r from ar_receipts where shop_id = p_shop and id = p_id::uuid;
  if not found then
    return;
  end if;
  perform app.books_seed_accounts(p_shop);
  perform app.books_put(p_shop, r.receipt_date, 'ar_receipt', p_id, 'Receipt ' || app.ar_label('RCT', r.seq), jsonb_build_array(
    jsonb_build_object('account', app.ar_receipt_account(p_shop, r), 'sen', r.amount_sen),
    app.books_line('customer_advances', -r.amount_sen)));
end
$$;

create function app.books_pending_ar_receipt_undo(p_shop uuid, p_from date) returns table (source_id text, source_date date)
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select r.id::text, r.cancelled_date from ar_receipts r where r.shop_id = p_shop and r.cancelled_date >= p_from
$$;

create function app.books_post_ar_receipt_undo(p_shop uuid, p_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  r ar_receipts;
  v_held text;
begin
  select * into r from ar_receipts where shop_id = p_shop and id = p_id::uuid;
  if not found or r.cancelled_date is null then
    return;
  end if;
  perform app.books_seed_accounts(p_shop);
  v_held := app.ar_held_key(p_shop, r.receipt_date);
  -- A typing mistake takes the receipt back where it went; cash handed back left the drawer (or the petty cash). Cash from
  -- before the books that was never received is a mistake in the opening balances.
  perform app.books_put(p_shop, r.cancelled_date, 'ar_receipt_undo', p_id, 'Receipt ' || app.ar_label('RCT', r.seq) || ' cancelled',
    jsonb_build_array(
      app.books_line(v_held, r.amount_sen),
      jsonb_build_object('account', case
        when r.handed_back and not r.kept_apart then app.b5_account(p_shop, app.books_drawer_key(p_shop, r.cancelled_date))
        when r.method = 'cash' and v_held = 'opening_difference' and not r.handed_back then app.b5_account(p_shop, 'opening_difference')
        else app.ar_receipt_account(p_shop, r) end, 'sen', -r.amount_sen)));
end
$$;

create function app.books_pending_ar_alloc(p_shop uuid, p_from date) returns table (source_id text, source_date date)
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select a.id::text, a.alloc_date from ar_allocations a where a.shop_id = p_shop and a.alloc_date >= p_from
$$;

create function app.books_post_ar_alloc(p_shop uuid, p_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  x record;
begin
  select a.sen, a.alloc_date, r.receipt_date, r.seq as receipt_seq, i.seq as invoice_seq into x
    from ar_allocations a
    join ar_receipts r on r.shop_id = p_shop and r.id = a.ar_receipt_id
    join ar_invoices i on i.shop_id = p_shop and i.id = a.ar_invoice_id
   where a.shop_id = p_shop and a.id = p_id::uuid;
  if not found then
    return;
  end if;
  perform app.books_seed_accounts(p_shop);
  perform app.books_put(p_shop, x.alloc_date, 'ar_alloc', p_id,
    'Receipt ' || app.ar_label('RCT', x.receipt_seq) || ' for invoice ' || app.ar_label('INV', x.invoice_seq),
    jsonb_build_array(app.books_line(app.ar_held_key(p_shop, x.receipt_date), x.sen), app.books_line('receivables', -x.sen)));
end
$$;

create function app.books_pending_ar_alloc_undo(p_shop uuid, p_from date) returns table (source_id text, source_date date)
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select a.id::text, a.undone_date from ar_allocations a where a.shop_id = p_shop and a.undone_date >= p_from
$$;

create function app.books_post_ar_alloc_undo(p_shop uuid, p_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  x record;
begin
  select a.sen, a.undone_date, r.receipt_date, r.seq as receipt_seq, i.seq as invoice_seq into x
    from ar_allocations a
    join ar_receipts r on r.shop_id = p_shop and r.id = a.ar_receipt_id
    join ar_invoices i on i.shop_id = p_shop and i.id = a.ar_invoice_id
   where a.shop_id = p_shop and a.id = p_id::uuid;
  if not found or x.undone_date is null then
    return;
  end if;
  perform app.books_seed_accounts(p_shop);
  perform app.books_put(p_shop, x.undone_date, 'ar_alloc_undo', p_id,
    'Receipt ' || app.ar_label('RCT', x.receipt_seq) || ' taken off invoice ' || app.ar_label('INV', x.invoice_seq),
    jsonb_build_array(app.books_line('receivables', x.sen), app.books_line(app.ar_held_key(p_shop, x.receipt_date), -x.sen)));
end
$$;

create function app.books_pending_ar_credit_note(p_shop uuid, p_from date) returns table (source_id text, source_date date)
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select c.id::text, c.note_date from ar_credit_notes c where c.shop_id = p_shop and c.note_date >= p_from
$$;

create function app.books_post_ar_credit_note(p_shop uuid, p_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  x record;
begin
  select c.*, i.seq as invoice_seq into x
    from ar_credit_notes c join ar_invoices i on i.shop_id = p_shop and i.id = c.ar_invoice_id
   where c.shop_id = p_shop and c.id = p_id::uuid;
  if not found then
    return;
  end if;
  perform app.books_put(p_shop, x.note_date, 'ar_credit_note', p_id,
    'Credit note ' || app.ar_label('CN', x.seq) || ' for invoice ' || app.ar_label('INV', x.invoice_seq),
    jsonb_build_array(app.books_line('refunds', x.net_sen), app.books_line('sst', x.sst_sen),
                      app.books_line('receivables', -x.total_sen)));
end
$$;

create function app.books_pending_ar_writeoff(p_shop uuid, p_from date) returns table (source_id text, source_date date)
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select w.id::text, w.writeoff_date from ar_writeoffs w where w.shop_id = p_shop and w.writeoff_date >= p_from
$$;

create function app.books_post_ar_writeoff(p_shop uuid, p_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  x record;
begin
  select w.*, i.seq as invoice_seq into x
    from ar_writeoffs w join ar_invoices i on i.shop_id = p_shop and i.id = w.ar_invoice_id
   where w.shop_id = p_shop and w.id = p_id::uuid;
  if not found then
    return;
  end if;
  perform app.books_seed_accounts(p_shop);
  perform app.books_put(p_shop, x.writeoff_date, 'ar_writeoff', p_id, 'Written off: invoice ' || app.ar_label('INV', x.invoice_seq),
    jsonb_build_array(app.books_line('bad_debts', x.sen), app.books_line('receivables', -x.sen)));
end
$$;

create function app.books_pending_ar_writeoff_undo(p_shop uuid, p_from date) returns table (source_id text, source_date date)
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select w.id::text, w.undone_date from ar_writeoffs w where w.shop_id = p_shop and w.undone_date >= p_from
$$;

create function app.books_post_ar_writeoff_undo(p_shop uuid, p_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  x record;
begin
  select w.*, i.seq as invoice_seq into x
    from ar_writeoffs w join ar_invoices i on i.shop_id = p_shop and i.id = w.ar_invoice_id
   where w.shop_id = p_shop and w.id = p_id::uuid;
  if not found or x.undone_date is null then
    return;
  end if;
  perform app.books_seed_accounts(p_shop);
  perform app.books_put(p_shop, x.undone_date, 'ar_writeoff_undo', p_id,
    'Write-off taken back: invoice ' || app.ar_label('INV', x.invoice_seq),
    jsonb_build_array(app.books_line('receivables', x.sen), app.books_line('bad_debts', -x.sen)));
end
$$;

revoke all on function
  app.ar_owed(uuid, date), app.ar_advance(uuid, uuid, date), app.ar_label(text, integer), app.ar_money_key(text), app.ar_money_account(uuid, text, uuid),
  app.ar_held_key(uuid, date), app.ar_receipt_account(uuid, ar_receipts),
  app.books_pending_ar_invoice(uuid, date), app.books_post_ar_invoice(uuid, text), app.books_pending_ar_receipt(uuid, date),
  app.books_post_ar_receipt(uuid, text), app.books_pending_ar_receipt_undo(uuid, date), app.books_post_ar_receipt_undo(uuid, text),
  app.books_pending_ar_alloc(uuid, date), app.books_post_ar_alloc(uuid, text), app.books_pending_ar_alloc_undo(uuid, date),
  app.books_post_ar_alloc_undo(uuid, text), app.books_pending_ar_credit_note(uuid, date), app.books_post_ar_credit_note(uuid, text),
  app.books_pending_ar_writeoff(uuid, date), app.books_post_ar_writeoff(uuid, text), app.books_pending_ar_writeoff_undo(uuid, date),
  app.books_post_ar_writeoff_undo(uuid, text)
  from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- "Check the books": two more lines, added to whatever the function already compares (text patches, so that other parts of
-- the add-on can add theirs too). The opening balances are offered the figure from the invoices dated before the start.
-- ---------------------------------------------------------------------------
select app.patch_function_text('app.books_check(uuid,date,date)'::regprocedure,
  $find$  select coalesce(sum((select count(*) from app.books_pending($find$,
  $new$  for r in
    select * from (values
      ('receivables', 'Money customers owe you (unpaid invoices)', array['receivables'], 1,
        (select coalesce(sum(o.owed_sen), 0)::bigint from app.ar_owed(p_shop, p_to) o)),
      ('customer_advances', 'Money customers paid in advance', array['customer_advances'], -1,
        app.ar_advance(p_shop, null, p_to))) as v (key, label, keys, sign, pos)
  loop
    v_books := app.books_balance(p_shop, r.keys, p_to) * r.sign;
    if r.pos <> 0 or v_books <> 0 then
      v_rows := v_rows || jsonb_build_object('key', r.key, 'label', r.label, 'posSen', r.pos, 'booksSen', v_books,
                                             'diffSen', v_books - r.pos, 'otherSen', 0, 'at', 'end');
    end if;
  end loop;

  select coalesce(sum((select count(*) from app.books_pending($new$);

select app.patch_function_text('app.books_opening_suggest(uuid,date)'::regprocedure,
  $find$'store_credit', greatest($find$,
  $new$'receivables', greatest(0, coalesce((select sum(o.owed_sen) from app.ar_owed(p_shop, p_start - 1) o), 0)),
    'store_credit', greatest($new$);

select app.patch_function_text('app.books_status(uuid)'::regprocedure,
  $find$array['store_credit', 'deposits', 'gift_cards']$find$,
  $new$array['store_credit', 'deposits', 'gift_cards', 'customer_advances']$new$);

select app.apply_permission_gates();
