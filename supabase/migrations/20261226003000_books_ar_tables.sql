-- Bookkeeping (money customers owe the shop), part 1: the tables.
--
-- As in B1, no API role reads or writes these: everything goes through bo_ar and bo_ar_write (part 2), which check the
-- permission. Customer accounts hold personal data (names, addresses, contacts).
--
-- A document that has been issued is never edited or deleted (the guards below); it is taken back by a new record with its own
-- date. What has been settled on an invoice is a column with a CHECK, so the database itself refuses to settle more than is
-- owed, whoever asks and however many ask at once.

create table ar_customers (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  request_id uuid not null,
  name text not null check (btrim(name) <> '' and char_length(name) <= 120),
  reg_no text not null default '' check (char_length(reg_no) <= 40),
  tin text not null default '' check (char_length(tin) <= 20),
  address text not null default '' check (char_length(address) <= 500),
  contact_name text not null default '' check (char_length(contact_name) <= 120),
  phone text not null default '' check (char_length(phone) <= 40),
  email text not null default '' check (char_length(email) <= 200),
  note text not null default '' check (char_length(note) <= 500),
  terms_days integer not null default 30 check (terms_days in (0, 7, 14, 30, 60)),
  -- Null: no limit.
  credit_limit_sen bigint null check (credit_limit_sen between 0 and 100000000000),
  active boolean not null default true,
  member_id text null,
  erased_at timestamptz null,
  version integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (shop_id, id),
  unique (shop_id, request_id),
  foreign key (shop_id, member_id) references members (shop_id, id)
);
create index ar_customers_member_idx on ar_customers (shop_id, member_id);

create table ar_invoices (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  request_id uuid not null,
  ar_customer_id uuid not null,
  status text not null default 'draft' check (status in ('draft', 'issued', 'cancelled')),
  -- Given on issue: without gaps, per shop.
  seq integer null check (seq >= 1),
  issue_date date null,
  due_date date null,
  terms_days integer not null check (terms_days in (0, 7, 14, 30, 60)),
  reference text not null default '' check (char_length(reference) <= 60),
  note text not null default '' check (char_length(note) <= 500),
  sst_rate_bp integer not null default 0 check (sst_rate_bp between 0 and 10000),
  subtotal_sen bigint not null default 0 check (subtotal_sen >= 0),
  sst_sen bigint not null default 0 check (sst_sen >= 0),
  total_sen bigint not null default 0 check (total_sen between 0 and 100000000000),
  -- Paid, credited and written off together. Never more than the invoice.
  settled_sen bigint not null default 0,
  constraint ar_invoices_not_oversettled check (settled_sen >= 0 and settled_sen <= total_sen),
  -- What the document said on the day it was issued.
  seller_name text not null default '',
  seller_reg_no text not null default '',
  seller_sst_no text not null default '',
  seller_address text not null default '',
  seller_phone text not null default '',
  buyer_name text not null default '',
  buyer_reg_no text not null default '',
  buyer_tin text not null default '',
  buyer_address text not null default '',
  created_by uuid null,
  created_at timestamptz not null default now(),
  issued_user uuid null,
  issued_at timestamptz null,
  version integer not null default 1,
  primary key (shop_id, id),
  unique (shop_id, request_id),
  unique (shop_id, seq),
  check ((status = 'draft') = (seq is null)),
  check ((status = 'draft') = (issue_date is null)),
  foreign key (shop_id, ar_customer_id) references ar_customers (shop_id, id)
);
create index ar_invoices_customer_idx on ar_invoices (shop_id, ar_customer_id);

create table ar_invoice_lines (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  ar_invoice_id uuid not null,
  line_no integer not null check (line_no >= 1),
  description text not null check (btrim(description) <> '' and char_length(description) <= 200),
  -- Quantity in thousandths, so 1.5 kg is 1500.
  qty_milli bigint not null check (qty_milli between 1 and 1000000000),
  unit_price_sen bigint not null check (unit_price_sen between 0 and 100000000000),
  amount_sen bigint not null check (amount_sen >= 0),
  taxed boolean not null,
  sst_sen bigint not null default 0 check (sst_sen >= 0),
  primary key (shop_id, id),
  unique (shop_id, ar_invoice_id, line_no),
  foreign key (shop_id, ar_invoice_id) references ar_invoices (shop_id, id)
);

create table ar_receipts (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  request_id uuid not null,
  ar_customer_id uuid not null,
  seq integer not null check (seq >= 1),
  receipt_date date not null,
  method text not null check (method in ('cash', 'bank_transfer', 'cheque', 'card', 'ewallet')),
  reference text not null default '' check (char_length(reference) <= 60),
  amount_sen bigint not null check (amount_sen between 1 and 100000000000),
  -- Which of the shop's bank accounts a transfer or cheque went into; null is the first. Foreign key added with them.
  bank_account_id uuid null check (bank_account_id is null or method in ('bank_transfer', 'cheque')),
  -- kept_apart: cash that did not go into the drawer (it counts as petty cash). after_shift_id: put into the drawer after
  -- that shift's closing count. No foreign key: history clean-up may delete the shift.
  kept_apart boolean not null default false,
  after_shift_id text null check (char_length(after_shift_id) <= 100),
  check (method = 'cash' or (after_shift_id is null and not kept_apart)),
  check (after_shift_id is null or not kept_apart),
  -- Cancelled with the money handed back. It only matters for a payment from before the books started.
  handed_back boolean not null default false,
  check (not handed_back or (cancelled_date is not null and method = 'cash')),
  -- How much of it is set against invoices. The rest is money paid in advance.
  used_sen bigint not null default 0,
  constraint ar_receipts_not_overused check (used_sen >= 0 and used_sen <= amount_sen),
  cancelled_date date null,
  cancel_reason text null check (char_length(cancel_reason) <= 300),
  cancelled_user uuid null,
  created_by uuid null,
  created_at timestamptz not null default now(),
  primary key (shop_id, id),
  unique (shop_id, request_id),
  unique (shop_id, seq),
  check (cancelled_date is null or used_sen = 0),
  foreign key (shop_id, ar_customer_id) references ar_customers (shop_id, id)
);
create index ar_receipts_customer_idx on ar_receipts (shop_id, ar_customer_id);
create trigger zz_check_tenant_refs before insert or update on ar_receipts
  for each row execute function app.check_tenant_refs('after_shift_id:shifts');

-- Money of one receipt set against one invoice.
create table ar_allocations (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  request_id uuid null,
  ar_receipt_id uuid not null,
  ar_invoice_id uuid not null,
  sen bigint not null check (sen >= 1),
  alloc_date date not null,
  undone_date date null,
  undone_user uuid null,
  created_by uuid null,
  created_at timestamptz not null default now(),
  primary key (shop_id, id),
  unique (shop_id, request_id),
  foreign key (shop_id, ar_receipt_id) references ar_receipts (shop_id, id),
  foreign key (shop_id, ar_invoice_id) references ar_invoices (shop_id, id)
);
create index ar_allocations_invoice_idx on ar_allocations (shop_id, ar_invoice_id);
create index ar_allocations_receipt_idx on ar_allocations (shop_id, ar_receipt_id);

create table ar_credit_notes (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  request_id uuid not null,
  ar_invoice_id uuid not null,
  seq integer not null check (seq >= 1),
  note_date date not null,
  reason text not null check (btrim(reason) <> '' and char_length(reason) <= 300),
  net_sen bigint not null check (net_sen >= 0),
  sst_sen bigint not null check (sst_sen >= 0),
  total_sen bigint not null check (total_sen >= 1),
  -- True when it took the whole invoice back (the invoice reads "cancelled").
  cancels boolean not null default false,
  created_by uuid null,
  created_at timestamptz not null default now(),
  primary key (shop_id, id),
  unique (shop_id, request_id),
  unique (shop_id, seq),
  check (total_sen = net_sen + sst_sen),
  foreign key (shop_id, ar_invoice_id) references ar_invoices (shop_id, id)
);
create index ar_credit_notes_invoice_idx on ar_credit_notes (shop_id, ar_invoice_id);

create table ar_writeoffs (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  request_id uuid not null,
  ar_invoice_id uuid not null,
  writeoff_date date not null,
  sen bigint not null check (sen >= 1),
  reason text not null check (btrim(reason) <> '' and char_length(reason) <= 300),
  undone_date date null,
  undone_user uuid null,
  created_by uuid null,
  created_at timestamptz not null default now(),
  primary key (shop_id, id),
  unique (shop_id, request_id),
  foreign key (shop_id, ar_invoice_id) references ar_invoices (shop_id, id)
);
create index ar_writeoffs_invoice_idx on ar_writeoffs (shop_id, ar_invoice_id);

-- The last number given, per kind of document. Taken inside the transaction that uses it, so there are no gaps.
create table ar_counters (
  shop_id uuid not null references shops (id),
  id text not null check (id in ('invoice', 'receipt', 'credit_note')),
  last_no integer not null check (last_no >= 0),
  primary key (shop_id, id)
);

do $$
declare
  t text;
begin
  foreach t in array array['ar_customers', 'ar_invoices', 'ar_invoice_lines', 'ar_receipts', 'ar_allocations', 'ar_credit_notes',
                           'ar_writeoffs', 'ar_counters'] loop
    execute format('create trigger aa_stamp_shop before insert or update on %I for each row execute function app.stamp_shop()', t);
    execute format('create trigger ab_assert_writable before insert or update or delete on public.%I
                      for each row execute function app.writable_trigger()', t);
    execute format('alter table %I enable row level security', t);
    execute format('create policy shop_isolation on %I for select to authenticated
                    using (shop_id = (select app.active_shop_id()) and shop_id = any ((select app.admin_shop_ids())::uuid[]))', t);
    execute format('revoke all on %I from public, anon, authenticated, service_role', t);
  end loop;
end
$$;

-- What the database itself refuses. These act on changes and removals only, so moving a shop (which only adds) is not stopped.
create function app.ar_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  o jsonb := to_jsonb(old);
  n jsonb;
  -- The columns that may still change once a row is written.
  v_free text[];
begin
  if tg_table_name = 'ar_invoices' and o ->> 'status' = 'draft' then
    return case when tg_op = 'DELETE' then old else new end;
  end if;
  if tg_table_name = 'ar_invoice_lines' then
    if exists (select 1 from ar_invoices i where i.shop_id = old.shop_id and i.id = (o ->> 'ar_invoice_id')::uuid and i.status = 'draft') then
      return case when tg_op = 'DELETE' then old else new end;
    end if;
    raise exception 'rejected: an issued document is never edited or deleted' using errcode = 'restrict_violation';
  end if;
  if tg_op = 'DELETE' then
    raise exception 'rejected: an issued document is never edited or deleted' using errcode = 'restrict_violation';
  end if;
  n := to_jsonb(new);
  v_free := case tg_table_name
    when 'ar_invoices' then array['settled_sen', 'status', 'version']
    when 'ar_receipts' then array['used_sen', 'cancelled_date', 'cancel_reason', 'cancelled_user', 'handed_back']
    when 'ar_allocations' then array['undone_date', 'undone_user']
    when 'ar_writeoffs' then array['undone_date', 'undone_user']
    else array[]::text[] end;
  if (o - v_free) <> (n - v_free)
     or (o ->> 'undone_date') is not null
     -- One thing about a cancelled payment may be taken back: "I gave it back", pressed by mistake.
     or ((o ->> 'cancelled_date') is not null and not (tg_table_name = 'ar_receipts' and o ->> 'handed_back' = 'true'
         and n ->> 'handed_back' = 'false' and o - 'handed_back' = n - 'handed_back'))
     or (tg_table_name = 'ar_invoices' and o ->> 'status' <> n ->> 'status' and n ->> 'status' <> 'cancelled') then
    raise exception 'rejected: an issued document is never edited or deleted' using errcode = 'restrict_violation';
  end if;
  return new;
end
$$;
revoke all on function app.ar_guard() from public, anon, authenticated;
do $$
declare
  t text;
begin
  foreach t in array array['ar_invoices', 'ar_invoice_lines', 'ar_receipts', 'ar_allocations', 'ar_credit_notes', 'ar_writeoffs'] loop
    execute format('create trigger ac_ar_guard before update or delete on %I for each row execute function app.ar_guard()', t);
  end loop;
end
$$;

-- Two accounts of its own. Their numbers are outside the ranges of the other parts of the add-on; a shop that already used
-- one gets the next free number (books_seed_accounts).
insert into app.books_account_template (code, name, type, system_key) values
  ('2230', 'Money customers paid in advance', 'liability', 'customer_advances'),
  ('7000', 'Debts written off (bad debts)', 'expense', 'bad_debts');

-- Moving a Solo shop to a server.
insert into app.import_tables (ord, tbl, cols, mapped, users, images) values
  (200, 'ar_customers', '{id,request_id,name,reg_no,tin,address,contact_name,phone,email,note,terms_days,credit_limit_sen,active,member_id,erased_at,version,created_at,updated_at}', '{id,request_id,member_id}', '{}', '{}'),
  (201, 'ar_invoices', '{id,request_id,ar_customer_id,status,seq,issue_date,due_date,terms_days,reference,note,sst_rate_bp,subtotal_sen,sst_sen,total_sen,settled_sen,seller_name,seller_reg_no,seller_sst_no,seller_address,seller_phone,buyer_name,buyer_reg_no,buyer_tin,buyer_address,created_by,created_at,issued_user,issued_at,version}', '{id,request_id,ar_customer_id}', '{created_by,issued_user}', '{}'),
  (202, 'ar_invoice_lines', '{id,ar_invoice_id,line_no,description,qty_milli,unit_price_sen,amount_sen,taxed,sst_sen}', '{id,ar_invoice_id}', '{}', '{}'),
  (203, 'ar_receipts', '{id,request_id,ar_customer_id,seq,receipt_date,method,reference,bank_account_id,kept_apart,after_shift_id,handed_back,amount_sen,used_sen,cancelled_date,cancel_reason,cancelled_user,created_by,created_at}', '{id,request_id,ar_customer_id,bank_account_id,after_shift_id}', '{created_by,cancelled_user}', '{}'),
  (204, 'ar_allocations', '{id,request_id,ar_receipt_id,ar_invoice_id,sen,alloc_date,undone_date,undone_user,created_by,created_at}', '{id,request_id,ar_receipt_id,ar_invoice_id}', '{created_by,undone_user}', '{}'),
  (205, 'ar_credit_notes', '{id,request_id,ar_invoice_id,seq,note_date,reason,net_sen,sst_sen,total_sen,cancels,created_by,created_at}', '{id,request_id,ar_invoice_id}', '{created_by}', '{}'),
  (206, 'ar_writeoffs', '{id,request_id,ar_invoice_id,writeoff_date,sen,reason,undone_date,undone_user,created_by,created_at}', '{id,request_id,ar_invoice_id}', '{created_by,undone_user}', '{}'),
  (207, 'ar_counters', '{id,last_no}', '{id}', '{}', '{}');

select app.apply_permission_gates();
