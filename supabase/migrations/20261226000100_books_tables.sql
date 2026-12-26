-- Bookkeeping, part 2: the tables of the ledger.
--
-- No table here is readable or writable by an API role: everything goes through bo_books and bo_books_write (part 5), which
-- check the permission. Row-level security is on all the same. No trigger is added to any table of the POS: the books are
-- posted from the POS records afterwards (parts 3 and 4), so nothing in here can fail, slow or refuse a sale or a sync.
--
-- Moving a Solo shop to a server: all these tables travel (app.import_tables, part 6), except books_errors and app.books_entitlements, which is
-- the hosted operator's own switch. Solo backups are copies of the whole database, so they hold them too.

-- ---------------------------------------------------------------------------
-- Who may use it. Free in Solo and on a self-hosted server (billing_mode 'selfhost'). On a hosted server the operator switches
-- it on per shop, in the SQL editor:  insert into app.books_entitlements (shop_id) values ('<shop id>');
-- ---------------------------------------------------------------------------
create table app.books_entitlements (
  shop_id uuid primary key references public.shops (id) on delete cascade,
  enabled_at timestamptz not null default now()
);
alter table app.books_entitlements enable row level security;
revoke all on app.books_entitlements from public, anon, authenticated, service_role;

create function app.books_available(p_shop uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce((select c.billing_mode from app.deployment_config c) = 'selfhost', false)
      or exists (select 1 from shops s where s.id = p_shop and s.plan = 'selfhost')
      or exists (select 1 from app.books_entitlements e where e.shop_id = p_shop)
$$;
revoke all on function app.books_available(uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- One row per shop that has ever turned bookkeeping on. Turning it off keeps everything.
-- ---------------------------------------------------------------------------
create table books_settings (
  shop_id uuid not null references shops (id),
  id text not null default 'books' check (id = 'books'),
  enabled boolean not null default true,
  -- Nothing dated before this day is posted: it is inside the opening balances.
  start_date date not null check (start_date between date '2000-01-01' and date '2100-01-01'),
  -- The month the financial year starts in.
  fy_start_month integer not null default 1 check (fy_start_month between 1 and 12),
  -- A team member the owner named as the accountant: may write journals and unlock months, as the owner may.
  accountant uuid null,
  -- History clean-up removed POS records before this day. The books keep their entries; those days cannot be re-checked.
  cleared_before date null,
  last_posted_at timestamptz null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (shop_id, id),
  unique (shop_id)
);

create table books_accounts (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  code text not null check (code ~ '^[0-9]{3,6}$'),
  name text not null check (btrim(name) <> '' and char_length(name) <= 80),
  type text not null check (type in ('asset', 'liability', 'equity', 'income', 'cost_of_sales', 'expense')),
  -- Set on the accounts the posting rules write to: those are locked.
  system_key text null check (system_key ~ '^[a-z_]{1,30}$'),
  hidden boolean not null default false,
  created_at timestamptz not null default now(),
  primary key (shop_id, id),
  unique (shop_id, code),
  unique (shop_id, system_key)
);

create table journal_entries (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  entry_no integer not null check (entry_no >= 1),
  -- The day it is booked on (decides the period).
  entry_date date not null,
  -- The day it happened. Differs only when that month was already locked (late).
  source_date date not null,
  late boolean not null default false,
  source_type text not null check (source_type ~ '^[a-z_]{1,30}$'),
  source_id text not null check (char_length(source_id) between 1 and 300),
  memo text not null default '' check (char_length(memo) <= 300),
  reverses uuid null,
  posted_at timestamptz not null default now(),
  posted_by uuid null,
  posted_by_label text not null default '',
  -- Higher each time a record is booked again after its first entry was taken back to be posted differently (app.books_redo).
  redo integer not null default 0 check (redo >= 0),
  -- The transaction that wrote it: lines can only be added in that one.
  txn bigint not null default txid_current(),
  primary key (shop_id, id),
  unique (shop_id, entry_no),
  -- The same source can never post twice (apart from being posted again after app.books_redo took it back).
  unique (shop_id, source_type, source_id, redo),
  unique (shop_id, reverses),
  foreign key (shop_id, reverses) references journal_entries (shop_id, id)
);
create index journal_entries_date_idx on journal_entries (shop_id, entry_date, entry_no);

create table journal_lines (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  entry_id uuid not null,
  line_no integer not null check (line_no >= 1),
  account_id uuid not null,
  debit_sen bigint not null default 0 check (debit_sen >= 0),
  credit_sen bigint not null default 0 check (credit_sen >= 0),
  primary key (shop_id, id),
  unique (shop_id, entry_id, line_no),
  check ((debit_sen > 0) <> (credit_sen > 0)),
  foreign key (shop_id, entry_id) references journal_entries (shop_id, id),
  foreign key (shop_id, account_id) references books_accounts (shop_id, id)
);
create index journal_lines_account_idx on journal_lines (shop_id, account_id);
create index journal_lines_entry_idx on journal_lines (shop_id, entry_id);

-- Locking and unlocking a month, every time. A month is locked when its latest row says so.
create table books_period_events (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  month date not null check (extract(day from month) = 1),
  seq integer not null,
  locked boolean not null,
  reason text not null check (btrim(reason) <> '' and char_length(reason) <= 300),
  at timestamptz not null default now(),
  by_user uuid null,
  by_label text not null default '',
  primary key (shop_id, id),
  unique (shop_id, month, seq)
);

-- POS records that are worth nothing in money (stock with no cost), so they are not looked at again. History clean-up also
-- keeps here what it needs of the drawer's shifts it deletes (app.books_before_cleanup); only those rows fill the last columns.
create table books_skipped (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  source_type text not null,
  source_id text not null,
  outlet_id uuid null,
  at timestamptz null,
  day date null,
  sen bigint null,
  foreign key (shop_id, outlet_id) references outlets (shop_id, id),
  primary key (shop_id, id),
  unique (shop_id, source_type, source_id)
);

-- Records the posting could not turn into an entry: shown to the owner and tried again on every run.
create table books_errors (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  source_type text not null,
  source_id text not null,
  source_date date not null,
  message text not null,
  attempts integer not null default 1,
  first_at timestamptz not null default now(),
  last_at timestamptz not null default now(),
  primary key (shop_id, id),
  unique (shop_id, source_type, source_id)
);

do $$
declare
  t text;
begin
  foreach t in array array['books_settings', 'books_accounts', 'journal_entries', 'journal_lines', 'books_period_events', 'books_skipped',
                           'books_errors'] loop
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
-- What the database itself refuses, whoever asks. (Deleting a whole shop switches user triggers off: purge_shop.)
-- ---------------------------------------------------------------------------
create function app.books_immutable() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  raise exception 'rejected: the books are never edited or deleted, only reversed' using errcode = 'restrict_violation';
end
$$;

create function app.books_line_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if not exists (select 1 from journal_entries e where e.shop_id = new.shop_id and e.id = new.entry_id and e.txn = txid_current()) then
    raise exception 'rejected: a posted entry takes no more lines' using errcode = 'restrict_violation';
  end if;
  return new;
end
$$;

-- Deferred to the end of the transaction: every entry has at least two lines and debits equal credits.
create function app.books_balanced() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_entry uuid := case when tg_table_name = 'journal_lines' then (to_jsonb(new) ->> 'entry_id')::uuid else (to_jsonb(new) ->> 'id')::uuid end;
  v_n integer;
  v_diff numeric;
begin
  select count(*), coalesce(sum(debit_sen) - sum(credit_sen), 0) into v_n, v_diff
    from journal_lines where shop_id = new.shop_id and entry_id = v_entry;
  if v_n < 2 or v_diff <> 0 then
    raise exception 'rejected: the entry does not balance' using errcode = 'check_violation';
  end if;
  return null;
end
$$;

-- System accounts are locked; an account with entries keeps its type.
create function app.books_account_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if old.system_key is not null then
    raise exception 'rejected: that account is used by the till postings and is locked' using errcode = 'restrict_violation';
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  if new.system_key is not null or new.id <> old.id then
    raise exception 'rejected: bad account change' using errcode = 'restrict_violation';
  end if;
  if new.type <> old.type and exists (select 1 from journal_lines l where l.shop_id = old.shop_id and l.account_id = old.id) then
    raise exception 'rejected: an account with entries keeps its type' using errcode = 'restrict_violation';
  end if;
  return new;
end
$$;

revoke all on function app.books_immutable(), app.books_line_guard(), app.books_balanced(), app.books_account_guard()
  from public, anon, authenticated;

create trigger ac_immutable before update or delete on journal_entries for each row execute function app.books_immutable();
create trigger ac_immutable before update or delete on journal_lines for each row execute function app.books_immutable();
create trigger ac_immutable before update or delete on books_period_events for each row execute function app.books_immutable();
create trigger ac_line_guard before insert on journal_lines for each row execute function app.books_line_guard();
create trigger ac_account_guard before update or delete on books_accounts for each row execute function app.books_account_guard();
create constraint trigger zz_balanced after insert on journal_entries deferrable initially deferred
  for each row execute function app.books_balanced();
create constraint trigger zz_balanced after insert on journal_lines deferrable initially deferred
  for each row execute function app.books_balanced();

-- ---------------------------------------------------------------------------
-- The chart of accounts a shop starts with: a Malaysian small business. The ones with a key are written by the postings.
-- A later part of the add-on that needs another account of its own inserts a row here (with a system_key).
-- ---------------------------------------------------------------------------
create table app.books_account_template (
  code text primary key check (code ~ '^[0-9]{3,6}$'),
  name text not null,
  type text not null,
  system_key text null unique
);
alter table app.books_account_template enable row level security;
revoke all on app.books_account_template from public, anon, authenticated, service_role;

insert into app.books_account_template (code, name, type, system_key) values
    ('1000', 'Cash in the till and on hand', 'asset', 'cash'),
    ('1100', 'Money in the bank', 'asset', 'bank'),
    ('1110', 'Card payments not yet in the bank', 'asset', 'card_clearing'),
    ('1120', 'E-wallet and DuitNow payments not yet in the bank', 'asset', 'ewallet_clearing'),
    ('1130', 'Other payments not yet in the bank', 'asset', 'other_clearing'),
    ('1200', 'Money customers owe you (trade debtors)', 'asset', 'receivables'),
    ('1300', 'Stock of goods (inventory)', 'asset', 'inventory'),
    ('1310', 'Stock of ingredients (inventory)', 'asset', 'ingredients'),
    ('1400', 'Deposits you have paid (rent, utilities)', 'asset', 'deposits_paid'),
    ('1500', 'Equipment and renovation (fixed assets)', 'asset', 'equipment'),
    ('1999', 'Amounts to check (suspense)', 'asset', 'suspense'),
    ('2000', 'Money you owe suppliers (trade creditors)', 'liability', 'payables'),
    ('2110', 'Goods received, bill not yet entered', 'liability', 'grni'),
    ('2200', 'Store credit customers hold', 'liability', 'store_credit'),
    ('2210', 'Deposits you hold for customers', 'liability', 'deposits'),
    ('2220', 'Gift cards not yet used', 'liability', 'gift_cards'),
    ('2300', 'SST to pay the government (SST payable)', 'liability', 'sst'),
    ('2400', 'Wages, EPF, SOCSO, EIS and PCB still to pay', 'liability', null),
    ('2500', 'Loans', 'liability', 'loans'),
    ('3000', 'Money the owner put in (capital)', 'equity', 'capital'),
    ('3100', 'Money the owner took out (drawings)', 'equity', null),
    ('3200', 'Profit kept from earlier years (retained earnings)', 'equity', 'retained'),
    ('3900', 'Opening balance difference', 'equity', 'opening_difference'),
    ('4000', 'Sales', 'income', 'sales'),
    ('4010', 'Refunds and returns', 'income', 'refunds'),
    ('4090', 'Discounts given', 'income', 'discounts'),
    ('4100', 'Service charge', 'income', 'service_charge'),
    ('4200', 'Other income (kept deposits)', 'income', 'other_income'),
    ('4900', 'Rounding (5 sen)', 'income', 'rounding'),
    ('5000', 'Cost of goods sold', 'cost_of_sales', 'cogs'),
    ('5050', 'Goods made in house (moved into stock or sales)', 'cost_of_sales', 'made'),
    ('5100', 'Wastage and losses', 'cost_of_sales', 'wastage'),
    ('5200', 'Stock count and price-change adjustments', 'cost_of_sales', 'stock_adjust'),
    ('6000', 'Rent', 'expense', null),
    ('6010', 'Salaries and wages', 'expense', null),
    ('6020', 'EPF, SOCSO and EIS (employer)', 'expense', null),
    ('6030', 'Electricity and water', 'expense', null),
    ('6040', 'Phone and internet', 'expense', null),
    ('6050', 'Marketing and goodwill', 'expense', 'goodwill'),
    ('6060', 'Repairs and maintenance', 'expense', null),
    ('6070', 'Packaging and supplies', 'expense', null),
    ('6080', 'Transport', 'expense', null),
    ('6090', 'Bank and payment fees', 'expense', null),
    ('6100', 'Licences and permits', 'expense', null),
    ('6900', 'Drawer money not explained yet', 'expense', 'drawer_open'),
    ('6990', 'Other expenses', 'expense', null);

-- Puts in whatever the shop does not have yet. A system account whose number the shop already used gets the next free one.
create function app.books_seed_accounts(p_shop uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  t record;
  v_code text;
  v_first boolean := not exists (select 1 from books_accounts where shop_id = p_shop);
begin
  for t in select * from app.books_account_template order by code loop
    continue when t.system_key is null and not v_first;
    continue when t.system_key is not null and exists (select 1 from books_accounts where shop_id = p_shop and system_key = t.system_key);
    v_code := t.code;
    while exists (select 1 from books_accounts where shop_id = p_shop and code = v_code) loop
      v_code := (v_code::integer + 1)::text;
    end loop;
    insert into books_accounts (shop_id, code, name, type, system_key) values (p_shop, v_code, t.name, t.type, t.system_key);
  end loop;
end
$$;
revoke all on function app.books_seed_accounts(uuid) from public, anon, authenticated;

select app.apply_permission_gates();
