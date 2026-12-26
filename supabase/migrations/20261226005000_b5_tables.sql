-- Bank, cash and expenses, part 1: the tables.
--
-- The documents (expenses, money moves) are never edited or deleted, only cancelled, which reverses their entry. Statement
-- lines and matches are only ever switched off (removed_at). Nothing here is readable or writable by an API role: everything
-- goes through bo_money and bo_money_write (part 2). History clean-up never touches these tables; deleting a shop takes them
-- all (purge_shop); a Solo backup is a copy of the whole database; moving a Solo shop carries them (app.import_tables).

create table bank_accounts (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  request_id text not null check (char_length(request_id) between 1 and 80),
  name text not null check (btrim(name) <> '' and char_length(name) <= 60),
  bank_name text not null default '' check (char_length(bank_name) <= 60),
  -- Only the last four digits are ever stored.
  last4 text null check (last4 ~ '^[0-9]{4}$'),
  -- The system_key of its account in the books: 'bank' for the first (what sales and payments by bank transfer go to).
  ledger_key text not null check (ledger_key ~ '^bank(_[a-z]{1,6})?$'),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  primary key (shop_id, id),
  unique (shop_id, ledger_key),
  unique (shop_id, request_id)
);

create table expense_recurring (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  request_id text not null check (char_length(request_id) between 1 and 80),
  category text not null check (category ~ '^[a-z_]{1,20}$'),
  amount_sen bigint not null check (amount_sen > 0),
  day_of_month integer not null check (day_of_month between 1 and 31),
  paid_from text not null check (paid_from in ('drawer', 'petty', 'bank', 'own')),
  bank_account_id uuid null,
  payee text not null default '' check (char_length(payee) <= 80),
  note text not null default '' check (char_length(note) <= 300),
  -- The first month it is suggested for.
  from_month date not null check (extract(day from from_month) = 1),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  primary key (shop_id, id),
  unique (shop_id, request_id),
  foreign key (shop_id, bank_account_id) references bank_accounts (shop_id, id)
);

create table recurring_skips (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  expense_recurring_id uuid not null,
  month date not null check (extract(day from month) = 1),
  at timestamptz not null default now(),
  primary key (shop_id, id),
  unique (shop_id, expense_recurring_id, month),
  foreign key (shop_id, expense_recurring_id) references expense_recurring (shop_id, id)
);

create table expenses (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  request_id text not null check (char_length(request_id) between 1 and 80),
  expense_date date not null check (expense_date between date '2000-01-01' and date '2100-01-01'),
  amount_sen bigint not null check (amount_sen > 0 and amount_sen <= 100000000000),
  category text not null check (category ~ '^[a-z_]{1,20}$'),
  paid_from text not null check (paid_from in ('drawer', 'petty', 'bank', 'own')),
  bank_account_id uuid null,
  -- Taken from the drawer after this shift's closing count. No foreign key: history clean-up may delete the shift, and this
  -- document stays for 7 years.
  after_shift_id text null check (char_length(after_shift_id) <= 100),
  check (after_shift_id is null or paid_from = 'drawer'),
  event_id text null,
  expense_recurring_id uuid null,
  recurring_month date null,
  payee text not null default '' check (char_length(payee) <= 80),
  note text not null default '' check (char_length(note) <= 300),
  -- The receipt photo, when bill photos are there to hold it. Set once, never changed.
  photo_id uuid null,
  created_at timestamptz not null default now(),
  created_by uuid null,
  created_by_label text not null default '',
  cancelled_at timestamptz null,
  cancelled_by_user uuid null,
  cancelled_by_label text null,
  cancel_reason text null check (char_length(cancel_reason) <= 300),
  primary key (shop_id, id),
  unique (shop_id, request_id),
  foreign key (shop_id, bank_account_id) references bank_accounts (shop_id, id),
  foreign key (shop_id, event_id) references events (shop_id, id),
  foreign key (shop_id, expense_recurring_id) references expense_recurring (shop_id, id),
  check ((expense_recurring_id is null) = (recurring_month is null))
);
create unique index expenses_recurring_once on expenses (shop_id, expense_recurring_id, recurring_month)
  where cancelled_at is null and expense_recurring_id is not null;
create index expenses_date_idx on expenses (shop_id, expense_date);

-- Money moved between the pots of the business: the drawer, petty cash, the bank accounts, money on its way from card and
-- e-wallet payments, the owner.
create table money_moves (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  request_id text not null check (char_length(request_id) between 1 and 80),
  move_date date not null check (move_date between date '2000-01-01' and date '2100-01-01'),
  from_pot text not null check (from_pot in ('cash', 'petty', 'bank', 'owner', 'card_clearing', 'ewallet_clearing',
                                             'other_clearing', 'other_income', 'opening')),
  from_bank_account_id uuid null,
  -- 'opening': money that belongs to before the books started.
  to_pot text not null check (to_pot in ('cash', 'petty', 'bank', 'owner', 'opening')),
  to_bank_account_id uuid null,
  -- What left the source. The destination receives it less the fee.
  amount_sen bigint not null check (amount_sen > 0 and amount_sen <= 100000000000),
  fee_sen bigint not null default 0 check (fee_sen >= 0),
  note text not null default '' check (char_length(note) <= 300),
  -- Out of the drawer after this shift's closing count (from 'cash'), or put into it then (to 'cash'). Both: carried from
  -- that drawer into the one in use.
  after_shift_id text null check (char_length(after_shift_id) <= 100),
  check (after_shift_id is null or from_pot = 'cash' or to_pot = 'cash'),
  created_at timestamptz not null default now(),
  created_by uuid null,
  created_by_label text not null default '',
  cancelled_at timestamptz null,
  cancelled_by_user uuid null,
  cancelled_by_label text null,
  cancel_reason text null check (char_length(cancel_reason) <= 300),
  primary key (shop_id, id),
  unique (shop_id, request_id),
  check (fee_sen < amount_sen),
  foreign key (shop_id, from_bank_account_id) references bank_accounts (shop_id, id),
  foreign key (shop_id, to_bank_account_id) references bank_accounts (shop_id, id)
);
create index money_moves_date_idx on money_moves (shop_id, move_date);

-- Which till record a back-office record was: only for the list "Drawer money to explain". Nothing is booked from it.
-- An item is a cash in or out, a shift's count difference, or the change before a shift opened.
create table books_links (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  record_kind text not null check (record_kind in ('expense', 'money_move', 'ap_payment', 'ar_receipt', 'ar_handback', 'asset',
                                                   'asset_sale', 'left')),
  -- Null only for 'left': the owner said nobody knows.
  record_id uuid null,
  item_kind text not null check (item_kind in ('cash', 'count', 'gap')),
  -- The way the till record went when this was said. A count corrected the other way is a new thing to explain.
  is_out boolean not null,
  movement_id text null check (char_length(movement_id) <= 100),
  shift_id text null check (char_length(shift_id) <= 100),
  sen bigint not null check (sen > 0),
  at timestamptz not null default now(),
  primary key (shop_id, id),
  check ((record_kind = 'left') = (record_id is null)),
  check ((item_kind = 'cash') = (movement_id is not null)),
  check ((item_kind <> 'cash') = (shift_id is not null))
);
create index books_links_item_idx on books_links (shop_id, item_kind, movement_id, shift_id);
create index books_links_record_idx on books_links (shop_id, record_kind, record_id);

create table bank_lines (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  bank_account_id uuid not null,
  -- One upload: a wrong file can be taken out again as a whole.
  batch_id uuid not null,
  line_date date not null check (line_date between date '2000-01-01' and date '2100-01-01'),
  description text not null default '' check (char_length(description) <= 200),
  -- Money in is positive, money out negative.
  amount_sen bigint not null check (amount_sen <> 0 and abs(amount_sen) <= 100000000000),
  balance_sen bigint null check (abs(balance_sen) <= 100000000000),
  fingerprint text not null check (char_length(fingerprint) = 32),
  imported_at timestamptz not null default now(),
  removed_at timestamptz null,
  primary key (shop_id, id),
  foreign key (shop_id, bank_account_id) references bank_accounts (shop_id, id)
);
-- The same line of the same statement is only ever there once, however often the file is uploaded.
create unique index bank_lines_once on bank_lines (shop_id, bank_account_id, fingerprint) where removed_at is null;
create index bank_lines_date_idx on bank_lines (shop_id, bank_account_id, line_date);

create table bank_matches (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  bank_line_id uuid not null,
  journal_line_id uuid not null,
  at timestamptz not null default now(),
  by_user uuid null,
  removed_at timestamptz null,
  primary key (shop_id, id),
  foreign key (shop_id, bank_line_id) references bank_lines (shop_id, id),
  foreign key (shop_id, journal_line_id) references journal_lines (shop_id, id)
);
create unique index bank_matches_once on bank_matches (shop_id, journal_line_id) where removed_at is null;
create index bank_matches_line_idx on bank_matches (shop_id, bank_line_id) where removed_at is null;

-- The balance the bank's own statement shows on a day, as the owner confirmed it. The newest entry for a day counts.
create table bank_statement_balances (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  request_id text not null check (char_length(request_id) between 1 and 80),
  bank_account_id uuid not null,
  statement_date date not null check (statement_date between date '2000-01-01' and date '2100-01-01'),
  balance_sen bigint not null check (abs(balance_sen) <= 100000000000),
  seq integer not null,
  at timestamptz not null default now(),
  by_user uuid null,
  by_label text not null default '',
  primary key (shop_id, id),
  unique (shop_id, request_id),
  unique (shop_id, bank_account_id, statement_date, seq),
  foreign key (shop_id, bank_account_id) references bank_accounts (shop_id, id)
);

do $$
declare
  t text;
begin
  foreach t in array array['bank_accounts', 'expense_recurring', 'recurring_skips', 'expenses', 'money_moves', 'books_links',
                           'bank_lines', 'bank_matches', 'bank_statement_balances'] loop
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

-- A till record or shift named by a document must be this shop's (a missing one is allowed: it may have been cleaned up).
create trigger zz_check_tenant_refs before insert or update on expenses
  for each row execute function app.check_tenant_refs('after_shift_id:shifts');
create trigger zz_check_tenant_refs before insert or update on money_moves
  for each row execute function app.check_tenant_refs('after_shift_id:shifts');
create trigger zz_check_tenant_refs before insert or update on books_links
  for each row execute function app.check_tenant_refs('movement_id:cash_movements', 'shift_id:shifts');

-- A record is never edited or deleted. The only changes: it is cancelled or removed once, and a photo is attached once.
create function app.b5_record_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_old jsonb;
  v_new jsonb;
  k text;
begin
  if tg_op = 'UPDATE' then
    v_old := to_jsonb(old);
    v_new := to_jsonb(new);
    -- A receipt photo whose file never arrived is not a kept photo: the expense may be given another one.
    if tg_table_name = 'expenses' and v_old ->> 'photo_id' is not null and v_new ->> 'photo_id' is null and exists (
         select 1 from ap_photos f where f.shop_id = (v_old ->> 'shop_id')::uuid and f.id = (v_old ->> 'photo_id')::uuid
            and to_jsonb(f) ->> 'pending' = 'true') then
      v_old := v_old - 'photo_id';
      v_new := v_new - 'photo_id';
    end if;
    foreach k in array array['cancelled_at', 'cancelled_by_user', 'cancelled_by_label', 'cancel_reason', 'removed_at', 'photo_id'] loop
      -- Changeable only while it is still empty.
      if v_old ->> k is null then
        v_old := v_old - k;
        v_new := v_new - k;
      end if;
    end loop;
    if v_old = v_new then
      return new;
    end if;
  end if;
  raise exception 'rejected: the records are never edited or deleted, only cancelled' using errcode = 'restrict_violation';
end
$$;
revoke all on function app.b5_record_guard() from public, anon, authenticated;

do $$
declare
  t text;
begin
  foreach t in array array['expenses', 'money_moves', 'bank_lines', 'bank_matches', 'bank_statement_balances', 'recurring_skips'] loop
    execute format('create trigger ac_b5_record_guard before update or delete on %I for each row execute function app.b5_record_guard()', t);
  end loop;
end
$$;

-- New accounts of this part. The expense categories use the accounts B1 already seeds (6000 to 6990).
insert into app.books_account_template (code, name, type, system_key) values
  ('1150', 'Petty cash', 'asset', 'petty_cash'),
  ('6500', 'Stock and ingredients bought and paid at once', 'cost_of_sales', 'stock_bought');

select app.apply_permission_gates();
