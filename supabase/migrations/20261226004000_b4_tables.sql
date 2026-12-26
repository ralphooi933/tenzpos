-- Bookkeeping, part 1: fixed assets, year-end closes, and goods taken out of stock by a back-office invoice.
--
-- As in B1, no API role reads or writes these: everything goes through bo_reports, bo_reports_write and bo_books_export
-- (part 3). Nothing here is ever deleted by a person; an asset or a close is taken back by a new record.

create table fixed_assets (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  request_id text not null check (char_length(request_id) between 1 and 80),
  name text not null check (btrim(name) <> '' and char_length(name) <= 100),
  category text not null check (category in ('equipment', 'renovation', 'vehicle')),
  bought_date date not null check (bought_date between date '1950-01-01' and date '2100-01-01'),
  -- What it cost. For one already in the books: what it is worth there on the day it starts to be written down.
  cost_sen bigint not null check (cost_sen between 1 and 100000000000),
  -- What it is expected to be worth at the end.
  residual_sen bigint not null default 0 check (residual_sen >= 0),
  life_months integer not null check (life_months between 1 and 600),
  -- The first month written down.
  start_month date not null check (extract(day from start_month) = 1),
  -- 'already': the books have it from a bill, an expense or the opening balances; adding it books nothing.
  paid_from text not null check (paid_from in ('cash', 'petty', 'bank', 'own', 'already')),
  bank_account_id uuid null,
  -- Bought with cash taken from the drawer after this shift's closing count.
  after_shift_id text null check (char_length(after_shift_id) <= 100),
  check (after_shift_id is null or paid_from = 'cash'),
  note text not null default '' check (char_length(note) <= 300),
  disposed_date date null,
  proceeds_sen bigint null check (proceeds_sen between 0 and 100000000000),
  proceeds_to text null check (proceeds_to in ('cash', 'petty', 'bank', 'none')),
  proceeds_bank_id uuid null,
  -- Sold for cash put into the drawer after this shift's closing count.
  proceeds_after_shift_id text null check (char_length(proceeds_after_shift_id) <= 100),
  check (proceeds_to is not distinct from 'cash' or proceeds_after_shift_id is null),
  disposed_by_label text null,
  -- Goes up each time a disposal is undone, so the next one is a new record in the books.
  dispose_gen integer not null default 0,
  cancelled_at timestamptz null,
  cancelled_by_label text null,
  cancel_reason text null check (char_length(cancel_reason) <= 300),
  created_at timestamptz not null default now(),
  created_by uuid null,
  created_by_label text not null default '',
  primary key (shop_id, id),
  unique (shop_id, request_id),
  check (residual_sen < cost_sen),
  check ((disposed_date is null) = (proceeds_sen is null))
);

-- Till records and shifts have no shop in their keys, so these are checked by trigger. The bank accounts are tied in 6000.
create trigger zz_check_tenant_refs before insert or update on fixed_assets
  for each row execute function app.check_tenant_refs('after_shift_id:shifts',
    'proceeds_after_shift_id:shifts');

create table year_closes (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  request_id text not null check (char_length(request_id) between 1 and 80),
  fy_start date not null,
  fy_end date not null,
  seq integer not null check (seq >= 1),
  entry_id uuid null,
  -- Profit moved by this close (a loss is negative).
  profit_sen bigint not null,
  -- The months this close locked, to be opened again if it is undone.
  locked_months date[] not null default '{}',
  closed_at timestamptz not null default now(),
  created_by uuid null,
  closed_by_label text not null default '',
  undone_at timestamptz null,
  undone_by_label text null,
  undo_reason text null check (char_length(undo_reason) <= 300),
  primary key (shop_id, id),
  unique (shop_id, request_id),
  unique (shop_id, fy_end, seq),
  foreign key (shop_id, entry_id) references journal_entries (shop_id, id)
);

-- A line of a back-office invoice that names an item of the shop: issuing the invoice takes it out of stock.
create table ar_line_items (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  ar_invoice_id uuid not null,
  line_no integer not null,
  variant_id text not null,
  -- Pieces, or grams for an item sold by weight.
  stock_qty integer not null check (stock_qty between 1 and 100000000),
  -- The outlet the goods leave from (null until issued: then always set).
  outlet_id uuid null,
  primary key (shop_id, id),
  unique (shop_id, ar_invoice_id, line_no),
  foreign key (shop_id, ar_invoice_id) references ar_invoices (shop_id, id) on delete cascade,
  foreign key (shop_id, variant_id) references variants (shop_id, id),
  foreign key (shop_id, outlet_id) references outlets (shop_id, id)
);

-- What actually left stock for an invoice, and what came back with a credit note. No link to stock_movements: history
-- clean-up removes old movements.
create table ar_stock_moves (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  ar_invoice_id uuid not null,
  line_no integer not null,
  kind text not null check (kind in ('out', 'back')),
  ar_credit_note_id uuid null,
  movement_id text not null check (char_length(movement_id) <= 100),
  variant_id text not null,
  outlet_id uuid not null,
  qty integer not null check (qty > 0),
  cost_sen bigint not null check (cost_sen >= 0),
  -- Made to order: no finished goods to count, so the cost is booked against goods made, as at the till.
  made boolean not null,
  move_date date not null,
  created_at timestamptz not null default now(),
  primary key (shop_id, id),
  unique (shop_id, movement_id),
  foreign key (shop_id, ar_invoice_id) references ar_invoices (shop_id, id),
  foreign key (shop_id, ar_credit_note_id) references ar_credit_notes (shop_id, id),
  foreign key (shop_id, variant_id) references variants (shop_id, id),
  foreign key (shop_id, outlet_id) references outlets (shop_id, id)
);
create index ar_stock_moves_invoice_idx on ar_stock_moves (shop_id, ar_invoice_id);

do $$
declare
  t text;
begin
  foreach t in array array['fixed_assets', 'year_closes', 'ar_line_items', 'ar_stock_moves'] loop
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

-- What the database itself refuses: an asset or a close is never removed, and stock records never change.
create function app.b4_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  raise exception 'rejected: these records are never edited or deleted' using errcode = 'restrict_violation';
end
$$;
revoke all on function app.b4_guard() from public, anon, authenticated;
create trigger ac_b4_guard before delete on fixed_assets for each row execute function app.b4_guard();
create trigger ac_b4_guard before delete on year_closes for each row execute function app.b4_guard();
create trigger ac_b4_guard before update or delete on ar_stock_moves for each row execute function app.b4_guard();

insert into app.books_account_template (code, name, type, system_key) values
  ('1510', 'Renovation (fixed assets)', 'asset', 'renovation'),
  ('1520', 'Vehicles (fixed assets)', 'asset', 'vehicles'),
  ('1590', 'Wear and tear already written off (depreciation so far)', 'asset', 'accum_depreciation'),
  ('6700', 'Wear and tear of equipment and vehicles (depreciation)', 'expense', 'depreciation'),
  ('6710', 'Loss or gain on equipment sold or thrown out', 'expense', 'asset_disposal');

-- A draft's lines are replaced or deleted by B3: what they named goes with them.
create function app.b4_unlink() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  delete from ar_line_items where shop_id = old.shop_id and ar_invoice_id = old.ar_invoice_id and line_no = old.line_no;
  return old;
end
$$;
revoke all on function app.b4_unlink() from public, anon, authenticated;
create trigger zz_b4_unlink after delete on ar_invoice_lines for each row execute function app.b4_unlink();

-- Moving a Solo shop to a server.
insert into app.import_tables (ord, tbl, cols, mapped, users, images) values
  (400, 'fixed_assets', '{id,request_id,name,category,bought_date,cost_sen,residual_sen,life_months,start_month,paid_from,bank_account_id,after_shift_id,note,disposed_date,proceeds_sen,proceeds_to,proceeds_bank_id,proceeds_after_shift_id,disposed_by_label,dispose_gen,cancelled_at,cancelled_by_label,cancel_reason,created_at,created_by,created_by_label}',
        '{id,request_id,bank_account_id,proceeds_bank_id,after_shift_id,proceeds_after_shift_id}', '{created_by}', '{}'),
  (401, 'year_closes', '{id,request_id,fy_start,fy_end,seq,entry_id,profit_sen,locked_months,closed_at,created_by,closed_by_label,undone_at,undone_by_label,undo_reason}',
        '{id,request_id,entry_id}', '{created_by}', '{}'),
  (402, 'ar_line_items', '{id,ar_invoice_id,line_no,variant_id,stock_qty,outlet_id}', '{id,ar_invoice_id,variant_id,outlet_id}', '{}', '{}'),
  (403, 'ar_stock_moves', '{id,ar_invoice_id,line_no,kind,ar_credit_note_id,movement_id,variant_id,outlet_id,qty,cost_sen,made,move_date,created_at}',
        '{id,ar_invoice_id,ar_credit_note_id,movement_id,variant_id,outlet_id}', '{}', '{}');

select app.apply_permission_gates();
