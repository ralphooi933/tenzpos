-- Accounts payable, part 1: more about suppliers, and the tables of supplier bills, credit notes and payments.
--
-- No new table here is readable or writable by an API role: everything goes through bo_ap and bo_ap_write (part 2), which check
-- the permission. Row-level security is on all the same.

-- ---------------------------------------------------------------------------
-- Suppliers: one table (the purchasing one), with what a bill needs. Bank details sit beside it in a table nobody can select
-- from: purchasing managers read `suppliers` directly, and only the owner may see an account number in full.
-- ---------------------------------------------------------------------------
alter table suppliers
  add column registration_no text not null default '' check (char_length(registration_no) <= 40),
  add column tin text not null default '' check (char_length(tin) <= 30),
  add column sst_no text not null default '' check (char_length(sst_no) <= 30),
  add column payment_terms_days integer not null default 0 check (payment_terms_days in (0, 7, 14, 30, 60));

create table supplier_banks (
  shop_id uuid not null references shops (id),
  supplier_id uuid not null,
  bank_name text not null default '' check (char_length(bank_name) <= 80),
  account_name text not null default '' check (char_length(account_name) <= 120),
  account_no text not null default '' check (account_no ~ '^[0-9A-Za-z -]{0,40}$'),
  updated_at timestamptz not null default now(),
  primary key (shop_id, supplier_id),
  foreign key (shop_id, supplier_id) references suppliers (shop_id, id) on delete cascade
);

-- A supplier's bill, or a credit note from them (kind 'credit').
create table ap_bills (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  kind text not null default 'bill' check (kind in ('bill', 'credit')),
  -- A draft made at the counter may only name the supplier in words; approving needs one from the list.
  supplier_id uuid null,
  supplier_name text not null default '' check (char_length(supplier_name) <= 120),
  number text not null default '' check (char_length(number) <= 60),
  bill_date date not null check (bill_date between date '2000-01-01' and date '2100-01-01'),
  due_date date null check (due_date between date '2000-01-01' and date '2100-01-01'),
  total_sen bigint not null default 0 check (total_sen between 0 and 100000000000),
  sst_sen bigint not null default 0 check (sst_sen >= 0),
  -- The LHDN UUID of the supplier's e-invoice, when there is one.
  einvoice_uuid text not null default '' check (char_length(einvoice_uuid) <= 60),
  note text not null default '' check (char_length(note) <= 500),
  po_id uuid null,
  status text not null default 'draft' check (status in ('draft', 'approved', 'cancelled')),
  -- A bill: what has been paid or credited. A credit note: what of it has been used. Kept by the allocation trigger, and the
  -- check below is what refuses paying more than is owed, also when two people pay at once (the row is locked by the update).
  settled_sen bigint not null default 0,
  request_id text not null check (btrim(request_id) <> '' and char_length(request_id) <= 80),
  request_hash text not null default '',
  entered_user uuid null,
  entered_staff text null,
  edited_user uuid null,
  entered_label text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  version integer not null default 1,
  approved_user uuid null,
  approved_label text not null default '',
  approved_at timestamptz null,
  self_approved boolean not null default false,
  photos_at_approval integer not null default 0,
  cancelled_user uuid null,
  cancelled_label text not null default '',
  cancelled_at timestamptz null,
  cancel_reason text not null default '',
  primary key (shop_id, id),
  unique (shop_id, request_id),
  check (settled_sen between 0 and total_sen),
  check (sst_sen <= total_sen),
  check (status = 'draft' or (supplier_id is not null and total_sen > 0)),
  foreign key (shop_id, supplier_id) references suppliers (shop_id, id),
  foreign key (shop_id, po_id) references purchase_orders (shop_id, id)
);
create index ap_bills_supplier_idx on ap_bills (shop_id, supplier_id, bill_date);
create index ap_bills_status_idx on ap_bills (shop_id, status, due_date);

-- What the bill was for: amounts over accounts.
create table ap_bill_lines (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  ap_bill_id uuid not null,
  line_no integer not null check (line_no between 1 and 100),
  account_id uuid not null,
  description text not null default '' check (char_length(description) <= 200),
  amount_sen bigint not null check (amount_sen > 0),
  primary key (shop_id, id),
  unique (shop_id, ap_bill_id, line_no),
  foreign key (shop_id, ap_bill_id) references ap_bills (shop_id, id),
  foreign key (shop_id, account_id) references books_accounts (shop_id, id)
);

-- Deliveries (goods received against a purchase order) this bill charges for. A delivery is billed once.
create table ap_bill_receipts (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  ap_bill_id uuid not null,
  receipt_id uuid not null,
  amount_sen bigint not null check (amount_sen >= 0),
  active boolean not null default true,
  primary key (shop_id, id),
  foreign key (shop_id, ap_bill_id) references ap_bills (shop_id, id),
  foreign key (shop_id, receipt_id) references purchase_receipts (shop_id, id)
);
create unique index ap_bill_receipts_once on ap_bill_receipts (shop_id, receipt_id) where active;
create index ap_bill_receipts_bill_idx on ap_bill_receipts (shop_id, ap_bill_id);

-- What the bill charges per ordered item, to be compared with what was ordered and what arrived.
create table ap_bill_items (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  ap_bill_id uuid not null,
  po_line_id uuid not null,
  qty integer not null check (qty between 0 and 10000000),
  unit_cost_sen integer not null check (unit_cost_sen between 0 and 100000000),
  primary key (shop_id, id),
  unique (shop_id, ap_bill_id, po_line_id),
  foreign key (shop_id, ap_bill_id) references ap_bills (shop_id, id),
  foreign key (shop_id, po_line_id) references purchase_order_lines (shop_id, id)
);

create table ap_payments (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  supplier_id uuid not null,
  pay_date date not null check (pay_date between date '2000-01-01' and date '2100-01-01'),
  method text not null check (method in ('cash_drawer', 'bank', 'cheque')),
  reference text not null default '' check (char_length(reference) <= 80),
  note text not null default '' check (char_length(note) <= 300),
  total_sen bigint not null check (total_sen > 0),
  -- Paid from the drawer after this shift's closing count. Not a foreign key: history clean-up removes old shifts.
  after_shift_id text null check (char_length(after_shift_id) <= 100),
  -- Which of the shop's bank accounts a transfer or cheque was paid from; null is the first. Foreign key added with them.
  bank_account_id uuid null,
  request_id text not null check (btrim(request_id) <> '' and char_length(request_id) <= 80),
  request_hash text not null default '',
  status text not null default 'done' check (status in ('done', 'undone')),
  created_user uuid null,
  created_label text not null default '',
  created_at timestamptz not null default now(),
  undone_user uuid null,
  undone_label text not null default '',
  undone_at timestamptz null,
  undone_reason text not null default '',
  primary key (shop_id, id),
  unique (shop_id, request_id),
  check (after_shift_id is null or method = 'cash_drawer'),
  check (method <> 'cash_drawer' or bank_account_id is null),
  foreign key (shop_id, supplier_id) references suppliers (shop_id, id)
);
create index ap_payments_supplier_idx on ap_payments (shop_id, supplier_id, pay_date);
create trigger zz_check_tenant_refs before insert or update on ap_payments
  for each row execute function app.check_tenant_refs('after_shift_id:shifts');

-- Which bill a payment or a credit note pays.
create table ap_allocations (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  ap_bill_id uuid not null,
  ap_payment_id uuid null,
  ap_credit_id uuid null,
  amount_sen bigint not null check (amount_sen > 0),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  primary key (shop_id, id),
  check ((ap_payment_id is null) <> (ap_credit_id is null)),
  foreign key (shop_id, ap_bill_id) references ap_bills (shop_id, id),
  foreign key (shop_id, ap_payment_id) references ap_payments (shop_id, id),
  foreign key (shop_id, ap_credit_id) references ap_bills (shop_id, id)
);
create index ap_allocations_bill_idx on ap_allocations (shop_id, ap_bill_id);
create index ap_allocations_payment_idx on ap_allocations (shop_id, ap_payment_id);
create index ap_allocations_credit_idx on ap_allocations (shop_id, ap_credit_id);

-- Lines ticked against the supplier's own statement. doc_key is 'bill:<id>' (bills and credit notes) or 'payment:<id>'.
create table ap_ticks (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  doc_key text not null check (doc_key ~ '^(bill|payment):[0-9a-f-]{36}$'),
  ticked_label text not null default '',
  ticked_at timestamptz not null default now(),
  primary key (shop_id, id),
  unique (shop_id, doc_key)
);

do $$
declare
  t text;
begin
  foreach t in array array['supplier_banks', 'ap_bills', 'ap_bill_lines', 'ap_bill_receipts', 'ap_bill_items', 'ap_payments',
                           'ap_allocations', 'ap_ticks'] loop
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

-- ---------------------------------------------------------------------------
-- What the database itself refuses. An import (moving a Solo shop) writes finished documents, so these stand aside for it.
-- ---------------------------------------------------------------------------
-- An approved or cancelled bill keeps its contents for good: it can only be cancelled, and settled.
create function app.ap_bill_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if app.import_shop() is not null then
    if tg_level = 'STATEMENT' or tg_when = 'AFTER' then return null; end if;
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.status <> 'draft' or new.settled_sen <> 0 then
      raise exception 'rejected: a bill starts as a draft' using errcode = 'restrict_violation';
    end if;
    return new;
  end if;
  if tg_op = 'DELETE' then
    if old.status <> 'draft' then
      raise exception 'rejected: an approved bill is cancelled, never deleted' using errcode = 'restrict_violation';
    end if;
    return old;
  end if;
  if old.status = 'draft' then
    if new.status = 'cancelled' then
      raise exception 'rejected: a draft is thrown away, not cancelled' using errcode = 'restrict_violation';
    end if;
    return new;
  end if;
  if (to_jsonb(new) - array['status', 'settled_sen', 'updated_at', 'version', 'cancelled_user', 'cancelled_label', 'cancelled_at', 'cancel_reason'])
       <> (to_jsonb(old) - array['status', 'settled_sen', 'updated_at', 'version', 'cancelled_user', 'cancelled_label', 'cancelled_at', 'cancel_reason'])
     or (new.status <> old.status and not (old.status = 'approved' and new.status = 'cancelled'))
     or (old.status = 'cancelled' and new.status <> 'cancelled') then
    raise exception 'rejected: an approved bill cannot be changed, only cancelled' using errcode = 'restrict_violation';
  end if;
  if new.status = 'cancelled' and old.status = 'approved' and new.settled_sen <> 0 then
    raise exception 'rejected: undo its payments and credit notes first' using errcode = 'restrict_violation';
  end if;
  return new;
end
$$;

-- Lines, items and billed deliveries change only while their bill is a draft. A cancelled bill lets go of its deliveries.
create function app.ap_child_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_status text;
begin
  if app.import_shop() is not null then
    if tg_level = 'STATEMENT' or tg_when = 'AFTER' then return null; end if;
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  if tg_table_name = 'ap_bill_receipts' and tg_op = 'UPDATE' then
    if old.active and not new.active and (to_jsonb(new) - 'active') = (to_jsonb(old) - 'active') then
      return new;
    end if;
    raise exception 'rejected: a billed delivery cannot be changed' using errcode = 'restrict_violation';
  end if;
  select status into v_status from ap_bills
   where shop_id = case when tg_op = 'DELETE' then old.shop_id else new.shop_id end
     and id = case when tg_op = 'DELETE' then old.ap_bill_id else new.ap_bill_id end;
  if v_status is distinct from 'draft' then
    raise exception 'rejected: an approved bill cannot be changed, only cancelled' using errcode = 'restrict_violation';
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end
$$;

-- A payment is only ever undone.
create function app.ap_payment_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if app.import_shop() is not null then
    if tg_level = 'STATEMENT' or tg_when = 'AFTER' then return null; end if;
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  if tg_op = 'DELETE' then
    raise exception 'rejected: a payment is undone, never deleted' using errcode = 'restrict_violation';
  end if;
  if tg_op = 'UPDATE' then
    if old.status <> 'done' or new.status <> 'undone'
       or (to_jsonb(new) - array['status', 'undone_user', 'undone_label', 'undone_at', 'undone_reason'])
          <> (to_jsonb(old) - array['status', 'undone_user', 'undone_label', 'undone_at', 'undone_reason']) then
      raise exception 'rejected: a payment cannot be changed, only undone' using errcode = 'restrict_violation';
    end if;
    return new;
  end if;
  return new;
end
$$;

-- Keeps settled_sen of the bill (and of the credit note used). The check on ap_bills refuses going over.
create function app.ap_alloc_apply() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_delta bigint;
  v_supplier uuid;
  v_other uuid;
begin
  if app.import_shop() is not null then
    if tg_level = 'STATEMENT' or tg_when = 'AFTER' then return null; end if;
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  if tg_op = 'DELETE' or (tg_op = 'UPDATE' and not (old.active and not new.active and (to_jsonb(new) - 'active') = (to_jsonb(old) - 'active'))) then
    raise exception 'rejected: a payment on a bill can only be undone' using errcode = 'restrict_violation';
  end if;
  if tg_op = 'INSERT' and not new.active then
    raise exception 'rejected: bad payment';
  end if;
  v_delta := case when tg_op = 'INSERT' then new.amount_sen else -new.amount_sen end;
  update ap_bills set settled_sen = settled_sen + v_delta, updated_at = now()
   where shop_id = new.shop_id and id = new.ap_bill_id and kind = 'bill' and status = 'approved'
   returning supplier_id into v_supplier;
  if not found then
    raise exception 'rejected: that bill is not waiting for payment';
  end if;
  if new.ap_credit_id is not null then
    update ap_bills set settled_sen = settled_sen + v_delta, updated_at = now()
     where shop_id = new.shop_id and id = new.ap_credit_id and kind = 'credit' and status = 'approved'
     returning supplier_id into v_other;
  else
    select supplier_id into v_other from ap_payments
     where shop_id = new.shop_id and id = new.ap_payment_id and (status = 'done' or tg_op = 'UPDATE');
  end if;
  if v_other is distinct from v_supplier then
    raise exception 'rejected: that belongs to another supplier';
  end if;
  return new;
end
$$;

revoke all on function app.ap_bill_guard(), app.ap_child_guard(), app.ap_payment_guard(), app.ap_alloc_apply()
  from public, anon, authenticated;

create trigger ac_guard before insert or update or delete on ap_bills for each row execute function app.ap_bill_guard();
create trigger ac_guard before insert or update or delete on ap_bill_lines for each row execute function app.ap_child_guard();
create trigger ac_guard before insert or update or delete on ap_bill_items for each row execute function app.ap_child_guard();
create trigger ac_guard before insert or update or delete on ap_bill_receipts for each row execute function app.ap_child_guard();
create trigger ac_guard before insert or update or delete on ap_payments for each row execute function app.ap_payment_guard();
create trigger ac_apply before insert or update or delete on ap_allocations for each row execute function app.ap_alloc_apply();

-- ---------------------------------------------------------------------------
-- Moving a Solo shop to a server.
-- ---------------------------------------------------------------------------
update app.import_tables set cols = cols || '{registration_no,tin,sst_no,payment_terms_days}'::text[] where tbl = 'suppliers';

insert into app.import_tables (ord, tbl, cols, mapped, users, images) values
  (100, 'supplier_banks', '{supplier_id,bank_name,account_name,account_no,updated_at}', '{supplier_id}', '{}', '{}'),
  (101, 'ap_bills', '{id,kind,supplier_id,supplier_name,number,bill_date,due_date,total_sen,sst_sen,einvoice_uuid,note,po_id,status,settled_sen,request_id,request_hash,entered_user,entered_staff,edited_user,entered_label,created_at,updated_at,version,approved_user,approved_label,approved_at,self_approved,photos_at_approval,cancelled_user,cancelled_label,cancelled_at,cancel_reason}',
        '{id,supplier_id,po_id,request_id,entered_staff}', '{entered_user,edited_user,approved_user,cancelled_user}', '{}'),
  (102, 'ap_bill_lines', '{id,ap_bill_id,line_no,account_id,description,amount_sen}', '{id,ap_bill_id,account_id}', '{}', '{}'),
  (103, 'ap_bill_receipts', '{id,ap_bill_id,receipt_id,amount_sen,active}', '{id,ap_bill_id,receipt_id}', '{}', '{}'),
  (104, 'ap_bill_items', '{id,ap_bill_id,po_line_id,qty,unit_cost_sen}', '{id,ap_bill_id,po_line_id}', '{}', '{}'),
  (105, 'ap_payments', '{id,supplier_id,pay_date,method,reference,note,total_sen,after_shift_id,bank_account_id,request_id,request_hash,status,created_user,created_label,created_at,undone_user,undone_label,undone_at,undone_reason}',
        '{id,supplier_id,after_shift_id,bank_account_id,request_id}', '{created_user,undone_user}', '{}'),
  (106, 'ap_allocations', '{id,ap_bill_id,ap_payment_id,ap_credit_id,amount_sen,active,created_at}', '{id,ap_bill_id,ap_payment_id,ap_credit_id}', '{}', '{}'),
  (107, 'ap_ticks', '{id,doc_key,ticked_label,ticked_at}', '{id,doc_key}', '{}', '{}');

select app.apply_permission_gates();
