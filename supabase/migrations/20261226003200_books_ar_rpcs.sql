-- Bookkeeping, part 3: the two calls of the back office for customer accounts. bo_ar reads (a lapsed shop may still
-- read), bo_ar_write changes. Both need the `bookkeeping` permission. Writing off a debt and erasing a customer are the
-- owner's alone; credit notes and cancelled receipts cannot be done by the person who entered the document, unless that is
-- the owner or the named accountant.

create function app.ar_next(p_shop uuid, p_kind text) returns integer
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$
  insert into ar_counters as c (shop_id, id, last_no) values (p_shop, p_kind, 1)
  on conflict (shop_id, id) do update set last_no = c.last_no + 1
  returning last_no
$$;

-- A whole number of sen, quantity and so on, between two bounds.
create function app.ar_int(p jsonb, p_key text, p_min bigint, p_max bigint) returns bigint
language plpgsql immutable set search_path = pg_catalog, public, pg_temp
as $$
begin
  if p -> p_key is null or jsonb_typeof(p -> p_key) <> 'number' or not is_int(p -> p_key)
     or (p ->> p_key)::numeric < p_min or (p ->> p_key)::numeric > p_max then
    if p_max = app.books_max_sen() and jsonb_typeof(p -> p_key) = 'number' and (p ->> p_key)::numeric > p_max then
      raise exception 'rejected: an amount can be at most RM1,000,000,000';
    end if;
    raise exception 'rejected: bad %', replace(p_key, '_', ' ');
  end if;
  return (p ->> p_key)::bigint;
end
$$;

create function app.ar_text(p jsonb, p_key text, p_max integer, p_required boolean default false) returns text
language plpgsql immutable set search_path = pg_catalog, public, pg_temp
as $$
declare
  v text := app.plain_text(app.po_text(p, p_key, p_max, p_required));
begin
  if p_required and v = '' then
    raise exception 'rejected: % required', replace(p_key, '_', ' ');
  end if;
  return v;
end
$$;

create function app.ar_rm(p_sen bigint) returns text
language sql immutable set search_path = pg_catalog
as $$
  select 'RM ' || to_char(p_sen / 100.0, 'FM999,999,999,990.00')
$$;

-- A date the person chose may not fall in a month that is locked.
create function app.ar_open_day(p_shop uuid, p_day date) returns void
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if p_day > app.books_day(now()) then
    raise exception 'rejected: the date cannot be in the future';
  end if;
  if exists (select 1 from books_settings where shop_id = p_shop and start_date <= p_day) and app.books_month_locked(p_shop, p_day) then
    raise exception 'rejected: that month is locked';
  end if;
end
$$;

-- Whoever entered a document is not the only check on taking it back.
create function app.ar_second_person(p_shop uuid, p_created_by uuid) returns void
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if not app.books_is_accountant(p_shop) and p_created_by = auth.uid() then
    raise exception 'rejected: you entered this, so the owner or another manager has to take it back';
  end if;
end
$$;

-- Blanks the personal data of one account. Issued invoices keep what they said (business records); drafts go.
create function app.ar_erase_customer(p_shop uuid, p_id uuid, p_name text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if exists (select 1 from ar_invoices where shop_id = p_shop and ar_customer_id = p_id and status = 'issued' and settled_sen < total_sen)
     or exists (select 1 from ar_receipts where shop_id = p_shop and ar_customer_id = p_id and cancelled_date is null and used_sen < amount_sen) then
    raise exception 'rejected: this customer still owes money or has money paid in advance';
  end if;
  delete from ar_invoice_lines l using ar_invoices i
   where l.shop_id = p_shop and i.shop_id = p_shop and i.id = l.ar_invoice_id and i.ar_customer_id = p_id and i.status = 'draft';
  delete from ar_invoices where shop_id = p_shop and ar_customer_id = p_id and status = 'draft';
  update ar_customers set name = p_name, reg_no = '', tin = '', address = '', contact_name = '', phone = '', email = '', note = '',
         member_id = null, active = false, erased_at = now(), updated_at = now(), version = version + 1
   where shop_id = p_shop and id = p_id;
  perform app.audit_write(p_shop, 'ar.customer_erase', 'ar_customer', p_id::text, null, null);
end
$$;

-- Part of bo_erase_member.
create function app.ar_erase_member(p_shop uuid, p_member text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  c record;
begin
  for c in select id from ar_customers where shop_id = p_shop and member_id = p_member for update loop
    perform app.ar_erase_customer(p_shop, c.id, 'Deleted member');
  end loop;
end
$$;

select app.patch_function_text('public.bo_erase_member(text)'::regprocedure,
  $find$  v_national := substr(m.phone, 4);$find$,
  $new$  perform app.ar_erase_member(v_shop, p_id);
  v_national := substr(m.phone, 4);$new$);

-- ---------------------------------------------------------------------------
-- Reading
-- ---------------------------------------------------------------------------
-- What is unpaid today, by how late it is.
create function app.ar_aging(p_shop uuid, p_customer uuid, p_to date) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select jsonb_build_object(
    'current', coalesce(sum(owed_sen) filter (where p_to - due_date <= 0), 0),
    'd30', coalesce(sum(owed_sen) filter (where p_to - due_date between 1 and 30), 0),
    'd60', coalesce(sum(owed_sen) filter (where p_to - due_date between 31 and 60), 0),
    'd90', coalesce(sum(owed_sen) filter (where p_to - due_date between 61 and 90), 0),
    'over90', coalesce(sum(owed_sen) filter (where p_to - due_date > 90), 0))
    from app.ar_owed(p_shop, p_to) where p_customer is null or customer_id = p_customer
$$;

create function app.ar_invoice_row(i ar_invoices) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select jsonb_build_object('id', i.id, 'number', case when i.seq is null then null else app.ar_label('INV', i.seq) end,
    'status', i.status, 'issueDate', i.issue_date, 'dueDate', i.due_date, 'totalSen', i.total_sen, 'settledSen', i.settled_sen,
    'owedSen', case when i.status = 'issued' then i.total_sen - i.settled_sen else 0 end, 'version', i.version,
    'reference', i.reference)
$$;

create function app.ar_invoice_json(p_shop uuid, p_id uuid) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  i ar_invoices;
begin
  select * into i from ar_invoices where shop_id = p_shop and id = p_id;
  if not found then
    raise exception 'rejected: no such invoice';
  end if;
  return app.ar_invoice_row(i) || jsonb_build_object(
    'customerId', i.ar_customer_id, 'termsDays', i.terms_days, 'note', i.note, 'sstRateBp', i.sst_rate_bp,
    'subtotalSen', i.subtotal_sen, 'sstSen', i.sst_sen,
    'seller', jsonb_build_object('name', i.seller_name, 'regNo', i.seller_reg_no, 'sstNo', i.seller_sst_no, 'address', i.seller_address,
                                 'phone', i.seller_phone),
    'buyer', jsonb_build_object('name', i.buyer_name, 'regNo', i.buyer_reg_no, 'tin', i.buyer_tin, 'address', i.buyer_address),
    'customerName', (select name from ar_customers where shop_id = p_shop and id = i.ar_customer_id),
    'lines', coalesce((select jsonb_agg(jsonb_build_object('description', l.description, 'qtyMilli', l.qty_milli,
               'unitPriceSen', l.unit_price_sen, 'amountSen', l.amount_sen, 'taxed', l.taxed, 'sstSen', l.sst_sen) order by l.line_no)
               from ar_invoice_lines l where l.shop_id = p_shop and l.ar_invoice_id = i.id), '[]'),
    'payments', coalesce((select jsonb_agg(jsonb_build_object('id', a.id, 'receipt', app.ar_label('RCT', r.seq), 'date', a.alloc_date,
                  'sen', a.sen, 'undone', a.undone_date) order by a.alloc_date, r.seq)
                  from ar_allocations a join ar_receipts r on r.shop_id = p_shop and r.id = a.ar_receipt_id
                 where a.shop_id = p_shop and a.ar_invoice_id = i.id), '[]'),
    'creditNotes', coalesce((select jsonb_agg(jsonb_build_object('id', c.id, 'number', app.ar_label('CN', c.seq), 'date', c.note_date,
                  'totalSen', c.total_sen, 'sstSen', c.sst_sen, 'reason', c.reason) order by c.seq)
                  from ar_credit_notes c where c.shop_id = p_shop and c.ar_invoice_id = i.id), '[]'),
    'writeOffs', coalesce((select jsonb_agg(jsonb_build_object('id', w.id, 'date', w.writeoff_date, 'sen', w.sen, 'reason', w.reason,
                  'undone', w.undone_date) order by w.writeoff_date, w.created_at)
                  from ar_writeoffs w where w.shop_id = p_shop and w.ar_invoice_id = i.id), '[]'));
end
$$;

-- Everything that changes what a customer owes, one line each: charge (they owe more) or credit (less).
create function app.ar_movements(p_shop uuid, p_customer uuid)
returns table (day date, ord integer, at timestamptz, what text, ref text, charge_sen bigint, credit_sen bigint)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select i.issue_date, 1, i.issued_at, 'Invoice', app.ar_label('INV', i.seq), i.total_sen, 0::bigint
    from ar_invoices i where i.shop_id = p_shop and i.ar_customer_id = p_customer and i.status <> 'draft'
  union all
  select r.receipt_date, 2, r.created_at, 'Payment received', app.ar_label('RCT', r.seq), 0, r.amount_sen
    from ar_receipts r where r.shop_id = p_shop and r.ar_customer_id = p_customer
  union all
  select r.cancelled_date, 3, r.created_at, 'Payment cancelled', app.ar_label('RCT', r.seq), r.amount_sen, 0
    from ar_receipts r where r.shop_id = p_shop and r.ar_customer_id = p_customer and r.cancelled_date is not null
  union all
  select c.note_date, 4, c.created_at, 'Credit note', app.ar_label('CN', c.seq), 0, c.total_sen
    from ar_credit_notes c join ar_invoices i on i.shop_id = p_shop and i.id = c.ar_invoice_id
   where c.shop_id = p_shop and i.ar_customer_id = p_customer
  union all
  select w.writeoff_date, 5, w.created_at, 'Written off', app.ar_label('INV', i.seq), 0, w.sen
    from ar_writeoffs w join ar_invoices i on i.shop_id = p_shop and i.id = w.ar_invoice_id
   where w.shop_id = p_shop and i.ar_customer_id = p_customer
  union all
  select w.undone_date, 6, w.created_at, 'Write-off taken back', app.ar_label('INV', i.seq), w.sen, 0
    from ar_writeoffs w join ar_invoices i on i.shop_id = p_shop and i.id = w.ar_invoice_id
   where w.shop_id = p_shop and i.ar_customer_id = p_customer and w.undone_date is not null
$$;

create function app.ar_customer_json(c ar_customers) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select jsonb_build_object('id', c.id, 'name', c.name, 'regNo', c.reg_no, 'tin', c.tin, 'address', c.address,
    'contactName', c.contact_name, 'phone', c.phone, 'email', c.email, 'note', c.note, 'termsDays', c.terms_days,
    'creditLimitSen', c.credit_limit_sen, 'active', c.active, 'memberId', c.member_id, 'erased', c.erased_at is not null,
    'version', c.version)
$$;

create function public.bo_ar(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_json_checked boolean := app.check_json(p);
  v_shop uuid := app.active_shop_id();
  v_op text;
  v_today date := app.books_day(now());
  c ar_customers;
  v_from date;
  v_to date;
  v_open bigint;
begin
  perform require_owner();
  perform app.assert_bo_permission('bookkeeping');
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  v_op := p ->> 'op';
  if v_op = 'overview' then
    return jsonb_build_object('available', app.books_available(v_shop), 'today', v_today, 'isOwner', app.books_is_owner(v_shop),
      'sstRateBp', coalesce((select case when sst_enabled then sst_rate_bp else 0 end from settings where shop_id = v_shop), 0),
      'canLinkMembers', app.has_bo_permission('members'),
      'aging', app.ar_aging(v_shop, null, v_today),
      'customers', coalesce((
        select jsonb_agg(app.ar_customer_json(cu) || jsonb_build_object(
                 'owedSen', coalesce(o.owed, 0), 'overdueSen', coalesce(o.overdue, 0), 'advanceSen', coalesce(a.advance, 0))
               order by coalesce(o.overdue, 0) desc, coalesce(o.owed, 0) desc, lower(cu.name), cu.id)
          from ar_customers cu
          left join (select customer_id, sum(owed_sen)::bigint as owed, sum(owed_sen) filter (where due_date < v_today)::bigint as overdue
                       from app.ar_owed(v_shop, v_today) group by 1) o on o.customer_id = cu.id
          left join (select ar_customer_id, sum(amount_sen - used_sen)::bigint as advance from ar_receipts
                      where shop_id = v_shop and cancelled_date is null group by 1) a on a.ar_customer_id = cu.id
         where cu.shop_id = v_shop), '[]'));
  end if;
  if v_op = 'members' then
    perform app.assert_bo_permission('members');
    return jsonb_build_object('rows', coalesce((
      select jsonb_agg(jsonb_build_object('id', m.id, 'name', m.name, 'phone', m.phone_mask) order by lower(m.name), m.id)
        from (select id, name, phone_mask from members where shop_id = v_shop and active
                and strpos(lower(name), lower(app.ar_text(p, 'q', 60))) > 0 order by lower(name), id limit 20) m), '[]'));
  end if;
  if v_op = 'invoice' then
    return app.ar_invoice_json(v_shop, app.po_uuid(p, 'id'));
  end if;
  if v_op is null or v_op not in ('customer', 'statement') then
    raise exception 'rejected: bad payload';
  end if;
  select * into c from ar_customers where shop_id = v_shop and id = app.po_uuid(p, 'id');
  if not found then
    raise exception 'rejected: no such customer';
  end if;
  if v_op = 'customer' then
    return jsonb_build_object('customer', app.ar_customer_json(c),
      'memberName', (select name from members where shop_id = v_shop and id = c.member_id),
      'owedSen', coalesce((select sum(owed_sen) from app.ar_owed(v_shop, v_today) where customer_id = c.id), 0),
      'advanceSen', app.ar_advance(v_shop, c.id, v_today),
      'aging', app.ar_aging(v_shop, c.id, v_today),
      'invoices', coalesce((
        select jsonb_agg(app.ar_invoice_row(i) order by (i.status <> 'draft'), i.seq desc, i.created_at desc)
          from (select * from ar_invoices where shop_id = v_shop and ar_customer_id = c.id
                 order by (status <> 'draft'), (settled_sen >= total_sen), seq desc, created_at desc limit 200) i), '[]'),
      'receipts', coalesce((
        select jsonb_agg(jsonb_build_object('id', r.id, 'number', app.ar_label('RCT', r.seq), 'date', r.receipt_date, 'method', r.method,
                 'reference', r.reference, 'amountSen', r.amount_sen, -- Cash from before the books: whether it was handed back changes what cancelling it books.
                 'askBack', r.method = 'cash' and r.receipt_date < coalesce((select start_date from books_settings where shop_id = v_shop), r.receipt_date), 'unusedSen',
                 case when r.cancelled_date is null then r.amount_sen - r.used_sen else 0 end,
                 'cancelled', r.cancelled_date, 'cancelReason', r.cancel_reason, 'handedBack', r.handed_back,
                 'used', coalesce((select jsonb_agg(jsonb_build_object('id', a.id, 'invoiceId', a.ar_invoice_id,
                                     'invoice', app.ar_label('INV', i.seq), 'sen', a.sen) order by i.seq)
                                     from ar_allocations a join ar_invoices i on i.shop_id = v_shop and i.id = a.ar_invoice_id
                                    where a.shop_id = v_shop and a.ar_receipt_id = r.id and a.undone_date is null), '[]'))
               order by r.seq desc)
          from (select * from ar_receipts where shop_id = v_shop and ar_customer_id = c.id order by seq desc limit 100) r), '[]'));
  end if;
  v_from := app.books_date(p, 'from');
  v_to := app.books_date(p, 'to');
  if v_to < v_from then
    raise exception 'rejected: bad date';
  end if;
  select coalesce(sum(charge_sen - credit_sen), 0)::bigint into v_open from app.ar_movements(v_shop, c.id) where day < v_from;
  return jsonb_build_object('from', v_from, 'to', v_to, 'openingSen', v_open,
    'customer', app.ar_customer_json(c),
    'shop', (select jsonb_build_object('name', business_name, 'regNo', ssm_no, 'sstNo', sst_no, 'address', address, 'phone', phone)
               from settings where shop_id = v_shop),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object('date', x.day, 'what', x.what, 'ref', x.ref, 'chargeSen', x.charge_sen,
               'creditSen', x.credit_sen, 'balanceSen', v_open + x.run) order by x.day, x.ord, x.at, x.ref)
        from (select m.*, sum(m.charge_sen - m.credit_sen) over (order by m.day, m.ord, m.at, m.ref rows unbounded preceding)::bigint as run
                from app.ar_movements(v_shop, c.id) m where m.day between v_from and v_to) x), '[]'),
    'closingSen', v_open + coalesce((select sum(charge_sen - credit_sen) from app.ar_movements(v_shop, c.id)
                                      where day between v_from and v_to), 0),
    'aging', app.ar_aging(v_shop, c.id, v_to),
    'advanceSen', app.ar_advance(v_shop, c.id, v_to));
end
$$;

-- ---------------------------------------------------------------------------
-- Changing
-- ---------------------------------------------------------------------------
-- Sets money of a receipt against an invoice. The caller holds the customer's row lock.
create function app.ar_allocate(p_shop uuid, p_receipt ar_receipts, p_invoice uuid, p_sen bigint, p_day date, p_request uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  i ar_invoices;
  v_id uuid;
begin
  select * into i from ar_invoices where shop_id = p_shop and id = p_invoice for update;
  if not found or i.ar_customer_id <> p_receipt.ar_customer_id or i.status <> 'issued' then
    raise exception 'rejected: that invoice is not one of this customer''s unpaid invoices';
  end if;
  if p_sen > i.total_sen - i.settled_sen then
    raise exception 'rejected: that is more than is still owed on %', app.ar_label('INV', i.seq);
  end if;
  update ar_invoices set settled_sen = settled_sen + p_sen, version = version + 1 where shop_id = p_shop and id = i.id;
  update ar_receipts set used_sen = used_sen + p_sen where shop_id = p_shop and id = p_receipt.id;
  insert into ar_allocations (shop_id, request_id, ar_receipt_id, ar_invoice_id, sen, alloc_date, created_by)
  values (p_shop, p_request, p_receipt.id, i.id, p_sen, greatest(p_day, p_receipt.receipt_date, i.issue_date), auth.uid())
  returning id into v_id;
  perform app.books_try_post(p_shop, 'ar_alloc', v_id::text);
end
$$;

create function app.ar_unallocate(p_shop uuid, a ar_allocations, p_day date default null) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  update ar_allocations set undone_date = greatest(coalesce(p_day, app.books_day(now())), a.alloc_date), undone_user = auth.uid()
   where shop_id = p_shop and id = a.id;
  update ar_invoices set settled_sen = settled_sen - a.sen, version = version + 1 where shop_id = p_shop and id = a.ar_invoice_id;
  update ar_receipts set used_sen = used_sen - a.sen where shop_id = p_shop and id = a.ar_receipt_id;
  perform app.books_try_post(p_shop, 'ar_alloc_undo', a.id::text);
end
$$;

-- Locks the customer's row: every change of money for one customer happens one at a time.
create function app.ar_lock_customer(p_shop uuid, p_id uuid) returns ar_customers
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  c ar_customers;
begin
  select * into c from ar_customers where shop_id = p_shop and id = p_id for update;
  if not found then
    raise exception 'rejected: no such customer';
  end if;
  return c;
end
$$;

create function app.ar_save_customer(p_shop uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_id uuid := app.po_uuid(p, 'id');
  v_request uuid := app.po_uuid(p, 'request_id');
  v ar_customers;
  o ar_customers;
  v_changed text[];
begin
  v.name := app.ar_text(p, 'name', 120, true);
  v.reg_no := app.ar_text(p, 'reg_no', 40);
  v.tin := app.ar_text(p, 'tin', 20);
  v.address := app.ar_text(p, 'address', 500);
  v.contact_name := app.ar_text(p, 'contact_name', 120);
  v.phone := app.ar_text(p, 'phone', 40);
  v.email := app.ar_text(p, 'email', 200);
  v.note := app.ar_text(p, 'note', 500);
  if v.email <> '' and v.email !~ '^[^@[:space:]]+@[^@[:space:]]+$' then
    raise exception 'rejected: email does not look right';
  end if;
  v.terms_days := app.ar_int(p, 'terms_days', 0, 60);
  if v.terms_days not in (0, 7, 14, 30, 60) then
    raise exception 'rejected: bad terms days';
  end if;
  if coalesce(jsonb_typeof(p -> 'credit_limit_sen'), 'null') <> 'null' then
    v.credit_limit_sen := app.ar_int(p, 'credit_limit_sen', 0, app.books_max_sen());
  end if;
  v.active := coalesce((p -> 'active') <> 'false'::jsonb, true);
  v.member_id := nullif(app.ar_text(p, 'member_id', 200), '');
  if v_id is null then
    if v_request is null then
      raise exception 'rejected: bad payload';
    end if;
    select id into v_id from ar_customers where shop_id = p_shop and request_id = v_request;
    if found then
      return jsonb_build_object('id', v_id);
    end if;
  else
    o := app.ar_lock_customer(p_shop, v_id);
    if o.erased_at is not null then
      raise exception 'rejected: this account was erased';
    end if;
    if o.version <> app.ar_int(p, 'version', 1, 2000000000) then
      raise exception 'rejected: someone else changed this customer; open it again';
    end if;
  end if;
  -- Linking a person on the member list needs the members permission.
  if v.member_id is distinct from o.member_id and v.member_id is not null then
    perform app.assert_bo_permission('members');
    if not exists (select 1 from members where shop_id = p_shop and id = v.member_id) then
      raise exception 'rejected: unknown member';
    end if;
  end if;
  if v_id is null then
    insert into ar_customers (shop_id, request_id, name, reg_no, tin, address, contact_name, phone, email, note, terms_days,
                              credit_limit_sen, active, member_id)
    values (p_shop, v_request, v.name, v.reg_no, v.tin, v.address, v.contact_name, v.phone, v.email, v.note, v.terms_days,
            v.credit_limit_sen, v.active, v.member_id)
    returning id into v_id;
  else
    update ar_customers set name = v.name, reg_no = v.reg_no, tin = v.tin, address = v.address, contact_name = v.contact_name,
           phone = v.phone, email = v.email, note = v.note, terms_days = v.terms_days, credit_limit_sen = v.credit_limit_sen,
           active = v.active, member_id = v.member_id, version = version + 1, updated_at = now()
     where shop_id = p_shop and id = v_id;
  end if;
  -- The audit log says which details changed, not what they are: it outlives an erasure.
  select coalesce(array_agg(k order by k), '{}') into v_changed
    from unnest(array['name', 'reg_no', 'tin', 'address', 'contact_name', 'phone', 'email', 'note']) k
   where (to_jsonb(v) ->> k) is distinct from coalesce(to_jsonb(o) ->> k, '');
  perform app.audit_write(p_shop, case when o.id is null then 'ar.customer_create' else 'ar.customer_update' end, 'ar_customer',
    v_id::text,
    case when o.id is null then null
         else jsonb_build_object('terms_days', o.terms_days, 'credit_limit_sen', o.credit_limit_sen, 'active', o.active) end,
    jsonb_build_object('terms_days', v.terms_days, 'credit_limit_sen', v.credit_limit_sen, 'active', v.active,
                       'linked_member', v.member_id is not null, 'details_changed', v_changed));
  return jsonb_build_object('id', v_id);
end
$$;

create function app.ar_save_invoice(p_shop uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_id uuid := app.po_uuid(p, 'id');
  v_request uuid := app.po_uuid(p, 'request_id');
  c ar_customers;
  i ar_invoices;
  l jsonb;
  v_rate integer := coalesce((select case when sst_enabled then sst_rate_bp else 0 end from settings where shop_id = p_shop), 0);
  v_terms integer;
  v_no integer := 0;
  v_qty bigint;
  v_price bigint;
  v_amount numeric;
  v_sst bigint;
  v_sub numeric := 0;
  v_tax numeric := 0;
  v_taxed boolean;
begin
  c := app.ar_lock_customer(p_shop, app.po_uuid(p, 'customer_id'));
  if v_id is null then
    if v_request is null then
      raise exception 'rejected: bad payload';
    end if;
    select id into v_id from ar_invoices where shop_id = p_shop and request_id = v_request;
    if found then
      return jsonb_build_object('id', v_id);
    end if;
  else
    select * into i from ar_invoices where shop_id = p_shop and id = v_id for update;
    if not found or i.status <> 'draft' then
      raise exception 'rejected: only a draft can be changed';
    end if;
    if i.version <> app.ar_int(p, 'version', 1, 2000000000) then
      raise exception 'rejected: someone else changed this draft; open it again';
    end if;
  end if;
  if not c.active then
    raise exception 'rejected: this account is stopped';
  end if;
  v_terms := app.ar_int(p, 'terms_days', 0, 60);
  if v_terms not in (0, 7, 14, 30, 60) then
    raise exception 'rejected: bad terms days';
  end if;
  if jsonb_typeof(p -> 'lines') is distinct from 'array' or jsonb_array_length(p -> 'lines') not between 1 and 100 then
    raise exception 'rejected: an invoice has 1 to 100 lines';
  end if;
  if v_id is null then
    insert into ar_invoices (shop_id, request_id, ar_customer_id, terms_days, sst_rate_bp, created_by)
    values (p_shop, v_request, c.id, v_terms, v_rate, auth.uid()) returning id into v_id;
  else
    delete from ar_invoice_lines where shop_id = p_shop and ar_invoice_id = v_id;
  end if;
  for l in select value from jsonb_array_elements(p -> 'lines') loop
    if jsonb_typeof(l) <> 'object' then
      raise exception 'rejected: bad payload';
    end if;
    v_no := v_no + 1;
    v_qty := app.ar_int(l, 'qty_milli', 1, 1000000000);
    v_price := app.ar_int(l, 'unit_price_sen', 0, app.books_max_sen());
    v_amount := round(v_qty::numeric * v_price / 1000);
    if v_amount > app.books_max_sen() then
      raise exception 'rejected: an amount can be at most RM1,000,000,000';
    end if;
    v_taxed := v_rate > 0 and coalesce((l -> 'taxed') <> 'false'::jsonb, true);
    v_sst := case when v_taxed then round(v_amount * v_rate / 10000) else 0 end;
    v_sub := v_sub + v_amount;
    v_tax := v_tax + v_sst;
    insert into ar_invoice_lines (shop_id, ar_invoice_id, line_no, description, qty_milli, unit_price_sen, amount_sen, taxed, sst_sen)
    values (p_shop, v_id, v_no, app.ar_text(l, 'description', 200, true), v_qty, v_price, v_amount, v_taxed, v_sst);
  end loop;
  if v_sub + v_tax > app.books_max_sen() then
    raise exception 'rejected: an amount can be at most RM1,000,000,000';
  end if;
  update ar_invoices set ar_customer_id = c.id, terms_days = v_terms, sst_rate_bp = v_rate, subtotal_sen = v_sub, sst_sen = v_tax,
         total_sen = v_sub + v_tax, reference = app.ar_text(p, 'reference', 60), note = app.ar_text(p, 'note', 500), version = version + 1
   where shop_id = p_shop and id = v_id;
  perform app.audit_write(p_shop, 'ar.invoice_draft', 'ar_invoice', v_id::text, null, jsonb_build_object('total_sen', v_sub + v_tax));
  return jsonb_build_object('id', v_id);
end
$$;

create function app.ar_issue(p_shop uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_id uuid := app.po_uuid(p, 'id');
  c ar_customers;
  i ar_invoices;
  s settings;
  v_day date := case when p ? 'date' then app.books_date(p, 'date') else app.books_day(now()) end;
  v_owes bigint;
  v_seq integer;
begin
  select * into i from ar_invoices where shop_id = p_shop and id = v_id;
  if not found then
    raise exception 'rejected: no such invoice';
  end if;
  c := app.ar_lock_customer(p_shop, i.ar_customer_id);
  select * into i from ar_invoices where shop_id = p_shop and id = v_id for update;
  -- Pressed twice: it is issued, and that is the answer.
  if i.status <> 'draft' then
    return app.ar_invoice_json(p_shop, v_id);
  end if;
  if i.version <> app.ar_int(p, 'version', 1, 2000000000) then
    raise exception 'rejected: someone else changed this draft; open it again';
  end if;
  if not c.active then
    raise exception 'rejected: this account is stopped';
  end if;
  if i.total_sen <= 0 then
    raise exception 'rejected: the invoice is for nothing';
  end if;
  perform app.ar_open_day(p_shop, v_day);
  select * into s from settings where shop_id = p_shop;
  if i.sst_rate_bp <> coalesce(case when s.sst_enabled then s.sst_rate_bp else 0 end, 0) then
    raise exception 'rejected: the SST setting changed since this draft was saved; open it and save it again';
  end if;
  if c.credit_limit_sen is not null then
    v_owes := coalesce((select sum(total_sen - settled_sen) from ar_invoices
                         where shop_id = p_shop and ar_customer_id = c.id and status = 'issued'), 0)
            - coalesce((select sum(amount_sen - used_sen) from ar_receipts
                         where shop_id = p_shop and ar_customer_id = c.id and cancelled_date is null), 0);
    if v_owes + i.total_sen > c.credit_limit_sen and not (coalesce((p -> 'over_limit') = 'true'::jsonb, false) and app.books_is_owner(p_shop)) then
      raise exception 'rejected: over the credit limit of % (they would owe %)', app.ar_rm(c.credit_limit_sen), app.ar_rm(v_owes + i.total_sen);
    end if;
  end if;
  v_seq := app.ar_next(p_shop, 'invoice');
  update ar_invoices set status = 'issued', seq = v_seq, issue_date = v_day, due_date = v_day + i.terms_days,
         seller_name = coalesce(s.business_name, ''), seller_reg_no = coalesce(s.ssm_no, ''), seller_sst_no = coalesce(s.sst_no, ''),
         seller_address = coalesce(s.address, ''), seller_phone = coalesce(s.phone, ''),
         buyer_name = c.name, buyer_reg_no = c.reg_no, buyer_tin = c.tin, buyer_address = c.address,
         issued_user = auth.uid(), issued_at = now(), version = version + 1
   where shop_id = p_shop and id = v_id;
  perform app.audit_write(p_shop, 'ar.invoice_issue', 'ar_invoice', v_id::text, null,
    jsonb_build_object('number', app.ar_label('INV', v_seq), 'total_sen', i.total_sen, 'date', v_day,
                       'over_limit', coalesce(v_owes + i.total_sen > c.credit_limit_sen, false)));
  perform app.books_try_post(p_shop, 'ar_invoice', v_id::text);
  return app.ar_invoice_json(p_shop, v_id);
end
$$;

create function app.ar_receive(p_shop uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_request uuid := app.po_uuid(p, 'request_id');
  c ar_customers;
  r ar_receipts;
  v_amount bigint;
  v_day date;
  v_method text;
  v_bank uuid;
  v_after text;
  v_apart boolean;
  v_total bigint := 0;
  a jsonb;
  v_seen uuid[] := '{}';
  v_inv uuid;
  v_sen bigint;
begin
  c := app.ar_lock_customer(p_shop, app.po_uuid(p, 'customer_id'));
  v_amount := app.ar_int(p, 'amount_sen', 1, app.books_max_sen());
  if v_request is null then
    raise exception 'rejected: bad payload';
  end if;
  select * into r from ar_receipts where shop_id = p_shop and request_id = v_request;
  if found then
    if r.ar_customer_id <> c.id or r.amount_sen <> v_amount then
      raise exception 'rejected: that payment was already recorded with other figures';
    end if;
    return jsonb_build_object('id', r.id, 'number', app.ar_label('RCT', r.seq));
  end if;
  v_method := p ->> 'method';
  if v_method is null or v_method not in ('cash', 'bank_transfer', 'cheque', 'card', 'ewallet') then
    raise exception 'rejected: say how it was paid';
  end if;
  v_day := app.books_date(p, 'date');
  -- Cash goes into the drawer, unless it was kept apart from it.
  v_after := nullif(app.po_text(p, 'after_shift_id', 100), '');
  v_apart := coalesce(p -> 'kept_apart' = 'true'::jsonb, false);
  if (v_after is not null)::int + v_apart::int > (v_method = 'cash')::int then
    raise exception 'rejected: bad payload';
  end if;
  if v_after is not null and v_day < app.books_after(p_shop, v_after, -v_amount, v_day) then
    raise exception 'rejected: the date is before that shift closed';
  end if;
  perform app.ar_open_day(p_shop, v_day);
  if app.books_before_start(p_shop, v_day) then
    perform app.books_equity_gate(p_shop);
  end if;
  if jsonb_typeof(coalesce(p -> 'allocations', '[]')) <> 'array' or jsonb_array_length(coalesce(p -> 'allocations', '[]')) > 200 then
    raise exception 'rejected: bad payload';
  end if;
  if v_method in ('bank_transfer', 'cheque') then
    v_bank := app.b5_active_bank(p_shop, p, 'bank_account_id');
  end if;
  insert into ar_receipts (shop_id, request_id, ar_customer_id, seq, receipt_date, method, reference, bank_account_id, after_shift_id,
                           kept_apart, amount_sen, created_by)
  values (p_shop, v_request, c.id, app.ar_next(p_shop, 'receipt'), v_day, v_method, app.ar_text(p, 'reference', 60), v_bank, v_after,
          v_apart, v_amount, auth.uid())
  returning * into r;
  if v_method = 'cash' and not v_apart and v_after is null then
    perform app.books_link(p_shop, 'ar_receipt', r.id, p -> 'link');
  end if;
  perform app.books_try_post(p_shop, 'ar_receipt', r.id::text);
  for a in select value from jsonb_array_elements(coalesce(p -> 'allocations', '[]')) loop
    if jsonb_typeof(a) <> 'object' then
      raise exception 'rejected: bad payload';
    end if;
    v_inv := app.po_uuid(a, 'invoice_id');
    v_sen := app.ar_int(a, 'sen', 1, app.books_max_sen());
    if v_inv is null or v_inv = any (v_seen) then
      raise exception 'rejected: bad payload';
    end if;
    v_seen := v_seen || v_inv;
    v_total := v_total + v_sen;
    if v_total > v_amount then
      raise exception 'rejected: more is set against invoices than was received';
    end if;
    perform app.ar_allocate(p_shop, r, v_inv, v_sen, r.receipt_date, null);
  end loop;
  perform app.audit_write(p_shop, 'ar.receipt', 'ar_receipt', r.id::text, null,
    jsonb_build_object('number', app.ar_label('RCT', r.seq), 'amount_sen', v_amount, 'method', v_method, 'date', v_day));
  return jsonb_build_object('id', r.id, 'number', app.ar_label('RCT', r.seq));
end
$$;

-- A credit note: part or all of an invoice taken back. p_cancel: the whole invoice, which must have nothing paid on it.
create function app.ar_credit(p_shop uuid, p jsonb, p_cancel boolean) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_request uuid := app.po_uuid(p, 'request_id');
  v_inv uuid := app.po_uuid(p, 'invoice_id');
  i ar_invoices;
  n ar_credit_notes;
  v_sen bigint;
  v_reason text;
  v_done_total bigint;
  v_done_sst bigint;
  v_left_sst bigint;
  v_sst bigint;
  v_cancels boolean;
begin
  select * into i from ar_invoices where shop_id = p_shop and id = v_inv;
  if not found then
    raise exception 'rejected: no such invoice';
  end if;
  perform app.ar_lock_customer(p_shop, i.ar_customer_id);
  select * into i from ar_invoices where shop_id = p_shop and id = v_inv for update;
  if v_request is null then
    raise exception 'rejected: bad payload';
  end if;
  select * into n from ar_credit_notes where shop_id = p_shop and request_id = v_request;
  if found then
    return jsonb_build_object('id', n.id, 'number', app.ar_label('CN', n.seq));
  end if;
  if i.status <> 'issued' then
    raise exception 'rejected: that invoice cannot take a credit note';
  end if;
  perform app.ar_second_person(p_shop, i.issued_user);
  v_reason := app.ar_text(p, 'reason', 300, true);
  if p_cancel then
    if exists (select 1 from ar_allocations where shop_id = p_shop and ar_invoice_id = i.id and undone_date is null)
       or exists (select 1 from ar_writeoffs where shop_id = p_shop and ar_invoice_id = i.id and undone_date is null) then
      raise exception 'rejected: something was paid or written off on this invoice; take the payment off it first';
    end if;
    v_sen := i.total_sen - i.settled_sen;
  else
    v_sen := app.ar_int(p, 'amount_sen', 1, app.books_max_sen());
  end if;
  if v_sen > i.total_sen - i.settled_sen or v_sen < 1 then
    raise exception 'rejected: a credit note cannot be more than is still owed';
  end if;
  select coalesce(sum(total_sen), 0), coalesce(sum(sst_sen), 0) into v_done_total, v_done_sst
    from ar_credit_notes where shop_id = p_shop and ar_invoice_id = i.id;
  v_left_sst := i.sst_sen - v_done_sst;
  -- The SST share, so that credit notes for the whole invoice give back exactly the SST charged.
  if v_sen = i.total_sen - v_done_total then
    v_sst := v_left_sst;
  else
    v_sst := round(v_sen::numeric * i.sst_sen / i.total_sen);
    v_sst := greatest(v_sst, v_left_sst - (i.total_sen - v_done_total - v_sen));
    v_sst := least(v_sst, v_left_sst);
  end if;
  v_sst := least(v_sst, v_sen);
  v_cancels := v_sen = i.total_sen or (p_cancel and v_sen = i.total_sen - v_done_total);
  insert into ar_credit_notes (shop_id, request_id, ar_invoice_id, seq, note_date, reason, net_sen, sst_sen, total_sen, cancels, created_by)
  values (p_shop, v_request, i.id, app.ar_next(p_shop, 'credit_note'), app.books_day(now()), v_reason, v_sen - v_sst, v_sst, v_sen,
          v_cancels, auth.uid())
  returning * into n;
  update ar_invoices set settled_sen = settled_sen + v_sen, status = case when v_cancels then 'cancelled' else status end,
         version = version + 1
   where shop_id = p_shop and id = i.id;
  perform app.audit_write(p_shop, case when v_cancels then 'ar.invoice_cancel' else 'ar.credit_note' end, 'ar_invoice', i.id::text, null,
    jsonb_build_object('number', app.ar_label('CN', n.seq), 'total_sen', v_sen, 'reason', v_reason));
  perform app.books_try_post(p_shop, 'ar_credit_note', n.id::text);
  return jsonb_build_object('id', n.id, 'number', app.ar_label('CN', n.seq));
end
$$;

create function public.bo_ar_write(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_json_checked boolean := app.check_json(p);
  v_shop uuid := app.active_shop_id();
  v_op text;
  v_today date := app.books_day(now());
  c ar_customers;
  i ar_invoices;
  r ar_receipts;
  a ar_allocations;
  w ar_writeoffs;
  v_id uuid;
  v_request uuid;
  v_sen bigint;
  v_reason text;
  v_day date;
begin
  perform require_owner();
  perform app.assert_bo_permission('bookkeeping');
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  v_op := p ->> 'op';
  if v_op is null or v_op not in ('customer_save', 'customer_erase', 'invoice_save', 'invoice_delete', 'invoice_issue', 'invoice_cancel',
                                  'credit_note', 'receipt', 'apply', 'unapply', 'receipt_cancel', 'receipt_not_returned', 'writeoff', 'writeoff_undo') then
    raise exception 'rejected: bad payload';
  end if;
  perform app.assert_shop_writable(v_shop);
  if not app.books_available(v_shop) then
    raise exception 'rejected: bookkeeping is not part of this shop''s plan';
  end if;
  if v_op in ('customer_erase', 'writeoff', 'writeoff_undo') and not app.books_is_owner(v_shop) then
    raise exception 'rejected: only the shop owner can do this';
  end if;
  -- One change to the customer accounts of a shop at a time: numbers have no gaps and two payments cannot both fit.
  perform pg_advisory_xact_lock(7420005, hashtext(v_shop::text));

  if v_op = 'customer_save' then
    return app.ar_save_customer(v_shop, p);
  end if;
  if v_op = 'customer_erase' then
    c := app.ar_lock_customer(v_shop, app.po_uuid(p, 'id'));
    perform app.ar_erase_customer(v_shop, c.id, 'Deleted customer');
    return jsonb_build_object('id', c.id);
  end if;
  if v_op = 'invoice_save' then
    return app.ar_save_invoice(v_shop, p);
  end if;
  if v_op = 'invoice_delete' then
    select * into i from ar_invoices where shop_id = v_shop and id = app.po_uuid(p, 'id') for update;
    if not found then
      return jsonb_build_object('id', p ->> 'id');
    end if;
    if i.status <> 'draft' then
      raise exception 'rejected: an issued invoice is cancelled, not deleted';
    end if;
    delete from ar_invoice_lines where shop_id = v_shop and ar_invoice_id = i.id;
    delete from ar_invoices where shop_id = v_shop and id = i.id;
    perform app.audit_write(v_shop, 'ar.invoice_delete', 'ar_invoice', i.id::text, jsonb_build_object('total_sen', i.total_sen), null);
    return jsonb_build_object('id', i.id);
  end if;
  if v_op = 'invoice_issue' then
    return app.ar_issue(v_shop, p);
  end if;
  if v_op in ('invoice_cancel', 'credit_note') then
    return app.ar_credit(v_shop, p, v_op = 'invoice_cancel');
  end if;
  if v_op = 'receipt' then
    return app.ar_receive(v_shop, p);
  end if;

  if v_op = 'apply' then
    -- Money paid in advance, set against an invoice.
    v_request := app.po_uuid(p, 'request_id');
    if v_request is null then
      raise exception 'rejected: bad payload';
    end if;
    if exists (select 1 from ar_allocations where shop_id = v_shop and request_id = v_request) then
      return jsonb_build_object('ok', true);
    end if;
    select * into r from ar_receipts where shop_id = v_shop and id = app.po_uuid(p, 'receipt_id');
    if not found or r.cancelled_date is not null then
      raise exception 'rejected: no such payment';
    end if;
    perform app.ar_lock_customer(v_shop, r.ar_customer_id);
    if app.books_before_start(v_shop, r.receipt_date) then
      perform app.books_equity_gate(v_shop);
    end if;
    v_sen := app.ar_int(p, 'sen', 1, app.books_max_sen());
    if v_sen > r.amount_sen - r.used_sen then
      raise exception 'rejected: that is more than is left of the payment';
    end if;
    perform app.ar_allocate(v_shop, r, app.po_uuid(p, 'invoice_id'), v_sen, v_today, v_request);
    perform app.audit_write(v_shop, 'ar.apply', 'ar_receipt', r.id::text, null, jsonb_build_object('sen', v_sen, 'invoice', p ->> 'invoice_id'));
    return jsonb_build_object('ok', true);
  end if;

  if v_op = 'unapply' then
    select * into a from ar_allocations where shop_id = v_shop and id = app.po_uuid(p, 'allocation_id');
    if not found then
      raise exception 'rejected: no such payment';
    end if;
    if a.undone_date is null then
      select * into r from ar_receipts where shop_id = v_shop and id = a.ar_receipt_id;
      perform app.ar_lock_customer(v_shop, r.ar_customer_id);
      perform app.ar_second_person(v_shop, a.created_by);
      if app.books_before_start(v_shop, r.receipt_date) then
        perform app.books_equity_gate(v_shop);
      end if;
      perform app.ar_unallocate(v_shop, a);
      perform app.audit_write(v_shop, 'ar.unapply', 'ar_receipt', r.id::text, jsonb_build_object('sen', a.sen, 'invoice', a.ar_invoice_id), null);
    end if;
    return jsonb_build_object('ok', true);
  end if;

  if v_op = 'receipt_cancel' then
    select * into r from ar_receipts where shop_id = v_shop and id = app.po_uuid(p, 'receipt_id');
    if not found then
      raise exception 'rejected: no such payment';
    end if;
    perform app.ar_lock_customer(v_shop, r.ar_customer_id);
    if r.cancelled_date is null then
      perform app.ar_second_person(v_shop, r.created_by);
      if app.books_before_start(v_shop, r.receipt_date) then
        perform app.books_equity_gate(v_shop);
      end if;
      v_reason := app.ar_text(p, 'reason', 300, true);
      v_day := v_today;
      v_day := greatest(v_day, r.receipt_date,
        (select max(alloc_date) from ar_allocations where shop_id = v_shop and ar_receipt_id = r.id and undone_date is null));
      for a in select * from ar_allocations where shop_id = v_shop and ar_receipt_id = r.id and undone_date is null order by id loop
        perform app.ar_unallocate(v_shop, a, v_day);
      end loop;
      update ar_receipts set cancelled_date = v_day, cancel_reason = v_reason, cancelled_user = auth.uid(),
             handed_back = r.method = 'cash' and coalesce(p -> 'handed_back' = 'true'::jsonb, false)
       where shop_id = v_shop and id = r.id;
      if not r.kept_apart and coalesce(p -> 'handed_back' = 'true'::jsonb, false) and r.method = 'cash' then
        perform app.books_link(v_shop, 'ar_handback', r.id, p -> 'link');
      end if;
      perform app.audit_write(v_shop, 'ar.receipt_cancel', 'ar_receipt', r.id::text,
        jsonb_build_object('number', app.ar_label('RCT', r.seq), 'amount_sen', r.amount_sen), jsonb_build_object('reason', v_reason));
      perform app.books_try_post(v_shop, 'ar_receipt_undo', r.id::text);
    end if;
    return jsonb_build_object('ok', true);
  end if;

  -- "Yes, I gave it back" was a mistake: the cancel is booked again as a payment that never happened. Same rights, same days.
  if v_op = 'receipt_not_returned' then
    select * into r from ar_receipts where shop_id = v_shop and id = app.po_uuid(p, 'receipt_id');
    if not found or r.cancelled_date is null then
      raise exception 'rejected: no such cancelled payment';
    end if;
    perform app.ar_lock_customer(v_shop, r.ar_customer_id);
    if r.handed_back then
      perform app.ar_second_person(v_shop, r.created_by);
      if app.books_before_start(v_shop, r.receipt_date) then
        perform app.books_equity_gate(v_shop);
      end if;
      update ar_receipts set handed_back = false where shop_id = v_shop and id = r.id;
      delete from books_links where shop_id = v_shop and record_kind = 'ar_handback' and record_id = r.id;
      perform app.audit_write(v_shop, 'ar.receipt_not_returned', 'ar_receipt', r.id::text, null,
        jsonb_build_object('number', app.ar_label('RCT', r.seq), 'amount_sen', r.amount_sen));
      perform app.books_redo(v_shop, 'ar_receipt_undo', r.id::text);
      perform app.books_try_post(v_shop, 'ar_receipt_undo', r.id::text);
    end if;
    return jsonb_build_object('ok', true);
  end if;

  if v_op = 'writeoff' then
    v_request := app.po_uuid(p, 'request_id');
    if v_request is null then
      raise exception 'rejected: bad payload';
    end if;
    select id into v_id from ar_writeoffs where shop_id = v_shop and request_id = v_request;
    if found then
      return jsonb_build_object('id', v_id);
    end if;
    select * into i from ar_invoices where shop_id = v_shop and id = app.po_uuid(p, 'invoice_id');
    if not found then
      raise exception 'rejected: no such invoice';
    end if;
    perform app.ar_lock_customer(v_shop, i.ar_customer_id);
    select * into i from ar_invoices where shop_id = v_shop and id = i.id for update;
    v_sen := i.total_sen - i.settled_sen;
    if i.status <> 'issued' or v_sen <= 0 then
      raise exception 'rejected: nothing is owed on that invoice';
    end if;
    v_reason := app.ar_text(p, 'reason', 300, true);
    insert into ar_writeoffs (shop_id, request_id, ar_invoice_id, writeoff_date, sen, reason, created_by)
    values (v_shop, v_request, i.id, greatest(v_today, i.issue_date), v_sen, v_reason, auth.uid()) returning id into v_id;
    update ar_invoices set settled_sen = settled_sen + v_sen, version = version + 1 where shop_id = v_shop and id = i.id;
    perform app.audit_write(v_shop, 'ar.writeoff', 'ar_invoice', i.id::text, null, jsonb_build_object('sen', v_sen, 'reason', v_reason));
    perform app.books_try_post(v_shop, 'ar_writeoff', v_id::text);
    return jsonb_build_object('id', v_id);
  end if;

  -- writeoff_undo: the money came in after all, or it was a mistake.
  select * into w from ar_writeoffs where shop_id = v_shop and id = app.po_uuid(p, 'writeoff_id');
  if not found then
    raise exception 'rejected: no such write-off';
  end if;
  select * into i from ar_invoices where shop_id = v_shop and id = w.ar_invoice_id;
  perform app.ar_lock_customer(v_shop, i.ar_customer_id);
  if w.undone_date is null then
    update ar_writeoffs set undone_date = greatest(v_today, w.writeoff_date), undone_user = auth.uid() where shop_id = v_shop and id = w.id;
    update ar_invoices set settled_sen = settled_sen - w.sen, version = version + 1 where shop_id = v_shop and id = w.ar_invoice_id;
    perform app.audit_write(v_shop, 'ar.writeoff_undo', 'ar_invoice', w.ar_invoice_id::text, jsonb_build_object('sen', w.sen), null);
    perform app.books_try_post(v_shop, 'ar_writeoff_undo', w.id::text);
  end if;
  return jsonb_build_object('id', w.id);
end
$$;

revoke all on function
  app.ar_next(uuid, text), app.ar_int(jsonb, text, bigint, bigint), app.ar_text(jsonb, text, integer, boolean), app.ar_rm(bigint),
  app.ar_open_day(uuid, date), app.ar_second_person(uuid, uuid), app.ar_erase_customer(uuid, uuid, text), app.ar_erase_member(uuid, text),
  app.ar_aging(uuid, uuid, date), app.ar_invoice_row(ar_invoices), app.ar_invoice_json(uuid, uuid), app.ar_movements(uuid, uuid),
  app.ar_customer_json(ar_customers), app.ar_allocate(uuid, ar_receipts, uuid, bigint, date, uuid), app.ar_unallocate(uuid, ar_allocations, date),
  app.ar_lock_customer(uuid, uuid), app.ar_save_customer(uuid, jsonb), app.ar_save_invoice(uuid, jsonb), app.ar_issue(uuid, jsonb),
  app.ar_receive(uuid, jsonb), app.ar_credit(uuid, jsonb, boolean), bo_ar(jsonb), bo_ar_write(jsonb)
  from public, anon, authenticated;
grant execute on function bo_ar(jsonb), bo_ar_write(jsonb) to authenticated;

select app.apply_permission_gates();
