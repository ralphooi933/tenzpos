-- Suppliers, purchase orders, their lines and receipts.
--
-- Suppliers hold contact details, so they are back-office only: no change_log trigger, so a tablet never pulls them (the stock-in
-- movement a receipt writes carries only the supplier's name, like a tablet's own stock-in). Nothing here is written by an API
-- role directly: the back office reads these tables (row-level security plus the `purchasing` permission) and writes through
-- the RPCs of the next migrations. The triggers below hold the rules whatever writes the rows.
--
-- Lines can be of more than one kind: `line_kind` says what a line is, `variant_id` is null for a line that is not a variant,
-- and the quantity and cost columns mean "stock base units" and "cost per base unit" for any kind. Another kind (ingredients,
-- 20261210400300) adds its own reference column and widens the kind check on order and receipt lines.

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
create table suppliers (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops (id),
  name text not null check (btrim(name) <> '' and char_length(name) <= 120),
  contact_person text not null default '' check (char_length(contact_person) <= 120),
  phone text not null default '' check (char_length(phone) <= 40),
  email text not null default '' check (char_length(email) <= 200),
  address text not null default '' check (char_length(address) <= 500),
  notes text not null default '' check (char_length(notes) <= 1000),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (shop_id, id)
);
-- One name per shop, ignoring case and spacing.
create unique index suppliers_shop_name_idx on suppliers (shop_id, lower(btrim(name)));

-- The next purchase order number of each shop. One row per shop; taking a number locks that row, so two people creating an order
-- at once get different numbers, and a number whose order failed is handed out again (the increment rolls back with it).
create table po_counters (
  shop_id uuid primary key references shops (id),
  last_no integer not null default 0 check (last_no >= 0)
);

create table purchase_orders (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops (id),
  -- PO-0001 and up, per shop.
  po_no integer not null check (po_no >= 1),
  -- Makes creating an order safe to retry: the same request id gives back the same order.
  request_id text null check (request_id is null or (btrim(request_id) <> '' and char_length(request_id) <= 80)),
  supplier_id uuid not null,
  reference text not null default '' check (char_length(reference) <= 80),
  remark text not null default '' check (char_length(remark) <= 1000),
  expected_date date null,
  status text not null default 'draft' check (status in ('draft', 'sent', 'partly_received', 'received', 'cancelled')),
  -- Sum of the lines, in sen, worked out by the server.
  total_sen bigint not null default 0 check (total_sen >= 0),
  -- Bumped by every change, so an editor holding an old copy is told instead of overwriting.
  version integer not null default 1,
  -- A partly received order that was closed with the rest never arriving.
  closed_short boolean not null default false,
  close_reason text not null default '',
  cancel_reason text not null default '',
  created_by uuid null references auth.users (id) on delete set null,
  created_by_label text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  sent_at timestamptz null,
  closed_at timestamptz null,
  cancelled_at timestamptz null,
  unique (shop_id, id),
  unique (shop_id, po_no),
  unique (shop_id, request_id),
  constraint purchase_orders_supplier_id_fkey foreign key (shop_id, supplier_id) references suppliers (shop_id, id)
);
create index purchase_orders_shop_status_idx on purchase_orders (shop_id, status);
create index purchase_orders_shop_supplier_idx on purchase_orders (shop_id, supplier_id);
create index purchase_orders_shop_created_idx on purchase_orders (shop_id, created_at desc);

create table purchase_order_lines (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops (id),
  po_id uuid not null,
  line_no integer not null check (line_no >= 1),
  -- What the line is for. Only a variant today.
  line_kind text not null default 'variant',
  variant_id text null,
  -- The name and the weighing of the variant as ordered (kept if the catalogue changes later).
  description text not null default '' check (char_length(description) <= 300),
  sold_by text not null default 'unit' check (sold_by in ('unit', 'kg', '100g')),
  -- In stock base units: pieces, or grams for a weighed variant (src/domain/weight.ts).
  qty_ordered integer not null check (qty_ordered >= 1),
  -- Per piece; for a weighed variant per kg (or per 100 g), the same figure as the variant's cost.
  unit_cost_sen integer not null check (unit_cost_sen >= 0),
  -- qty x cost as one amount (a weighed line: grams x cost per kg / 1000, rounded half up once). Server-owned.
  line_total_sen bigint not null default 0 check (line_total_sen >= 0),
  qty_received integer not null default 0 check (qty_received >= 0),
  unique (shop_id, id),
  unique (shop_id, po_id, line_no),
  constraint purchase_order_lines_po_id_fkey foreign key (shop_id, po_id) references purchase_orders (shop_id, id),
  constraint purchase_order_lines_variant_id_fkey foreign key (shop_id, variant_id) references variants (shop_id, id),
  constraint purchase_order_lines_kind_check check (line_kind = 'variant' and variant_id is not null)
);
create unique index purchase_order_lines_variant_key on purchase_order_lines (shop_id, po_id, variant_id) where variant_id is not null;

-- One receipt = one delivery against one order, kept as its own document: who received it and when.
create table purchase_receipts (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops (id),
  po_id uuid not null,
  -- 1, 2, ... within the order.
  receipt_no integer not null check (receipt_no >= 1),
  request_id text not null check (btrim(request_id) <> '' and char_length(request_id) <= 80),
  -- A fingerprint of what the request asked for: the same request id with another payload is refused.
  payload_hash text not null,
  received_at timestamptz not null default now(),
  received_by uuid null references auth.users (id) on delete set null,
  received_by_label text not null default '',
  note text not null default '' check (char_length(note) <= 500),
  total_sen bigint not null default 0 check (total_sen >= 0),
  -- The person confirmed receiving more than was ordered.
  over_confirmed boolean not null default false,
  unique (shop_id, id),
  unique (shop_id, request_id),
  unique (shop_id, po_id, receipt_no),
  constraint purchase_receipts_po_id_fkey foreign key (shop_id, po_id) references purchase_orders (shop_id, id)
);

create table purchase_receipt_lines (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops (id),
  receipt_id uuid not null,
  po_line_id uuid not null,
  line_kind text not null default 'variant',
  variant_id text null,
  qty integer not null check (qty >= 1),
  unit_cost_sen integer not null check (unit_cost_sen >= 0),
  line_total_sen bigint not null default 0 check (line_total_sen >= 0),
  -- How much of qty was beyond what the order still expected.
  over_qty integer not null default 0 check (over_qty >= 0),
  -- The person asked for the item's own cost to become this price.
  cost_updated boolean not null default false,
  -- The stock movement this line wrote.
  movement_ref text null,
  unique (shop_id, id),
  unique (shop_id, receipt_id, po_line_id),
  constraint purchase_receipt_lines_receipt_id_fkey foreign key (shop_id, receipt_id) references purchase_receipts (shop_id, id),
  constraint purchase_receipt_lines_po_line_id_fkey foreign key (shop_id, po_line_id) references purchase_order_lines (shop_id, id),
  constraint purchase_receipt_lines_variant_id_fkey foreign key (shop_id, variant_id) references variants (shop_id, id),
  constraint purchase_receipt_lines_kind_check check (line_kind = 'variant' and variant_id is not null)
);

-- ---------------------------------------------------------------------------
-- Tenancy plumbing: stamp, write gate, row-level security, reads only for `purchasing`
-- ---------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array['suppliers', 'po_counters', 'purchase_orders', 'purchase_order_lines', 'purchase_receipts', 'purchase_receipt_lines'] loop
    execute format('create trigger aa_stamp_shop before insert or update on %I for each row execute function app.stamp_shop()', t);
    execute format('create trigger ab_assert_writable before insert or update or delete on public.%I
                      for each row execute function app.writable_trigger()', t);
    execute format('alter table %I enable row level security', t);
    execute format('revoke all on %I from public, anon, authenticated', t);
  end loop;
  foreach t in array array['suppliers', 'purchase_orders', 'purchase_order_lines', 'purchase_receipts', 'purchase_receipt_lines'] loop
    execute format('create policy shop_isolation on %I for select to authenticated
                    using (shop_id = (select app.active_shop_id()) and shop_id = any ((select app.admin_shop_ids())::uuid[]))', t);
    -- A manager whose role lacks `purchasing` sees none of it (supplier contact details, costs).
    execute format('create policy purchasing_read on %I as restrictive for select to authenticated using ((select app.has_bo_permission(%L)))', t, 'purchasing');
    execute format('grant select on %I to authenticated', t);
  end loop;
end
$$;
-- (po_counters: row-level security on, no policy and no grant: only the server functions touch it.)

-- ---------------------------------------------------------------------------
-- Audit of supplier changes (name and active are recorded; other changed fields are named, not copied)
-- ---------------------------------------------------------------------------
create trigger zz_audit after insert or update or delete on suppliers
  for each row execute function app.audit_generic('supplier', 'supplier', 'id,name,active');

-- ---------------------------------------------------------------------------
-- Rules that hold however the rows are written
-- ---------------------------------------------------------------------------
-- Orders: the number, the shop and the creation never change; a status only moves forward.
create function app.po_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'rejected: a purchase order is cancelled, never deleted';
  end if;
  if new.po_no is distinct from old.po_no or new.request_id is distinct from old.request_id or new.created_at is distinct from old.created_at
     or new.created_by is distinct from old.created_by then
    raise exception 'rejected: the number and origin of a purchase order cannot change';
  end if;
  if new.status is distinct from old.status and not (
       (old.status = 'draft' and new.status in ('sent', 'cancelled'))
    or (old.status = 'sent' and new.status in ('partly_received', 'received', 'cancelled'))
    or (old.status = 'partly_received' and new.status = 'received')) then
    raise exception 'rejected: a % order cannot become %', replace(old.status, '_', ' '), replace(new.status, '_', ' ');
  end if;
  -- Only a draft changes its contents.
  if old.status <> 'draft' and (new.supplier_id is distinct from old.supplier_id or new.reference is distinct from old.reference
       or new.remark is distinct from old.remark or new.expected_date is distinct from old.expected_date) then
    raise exception 'rejected: only a draft can be edited';
  end if;
  return new;
end
$$;
create trigger ac_po_guard before update or delete on purchase_orders for each row execute function app.po_guard();

-- Lines: contents change only while the order is a draft; afterwards only qty_received moves (a receipt), and never down.
create function app.po_line_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_status text;
  v_shop uuid := coalesce(new.shop_id, old.shop_id);
  v_po uuid := coalesce(new.po_id, old.po_id);
begin
  select status into v_status from purchase_orders where shop_id = v_shop and id = v_po;
  if tg_op = 'UPDATE' and new.qty_received is distinct from old.qty_received and v_status in ('sent', 'partly_received') then
    if new.qty_received < old.qty_received then
      raise exception 'rejected: received quantities never go down';
    end if;
    if new.line_kind is distinct from old.line_kind or new.variant_id is distinct from old.variant_id or new.sold_by is distinct from old.sold_by
       or new.qty_ordered is distinct from old.qty_ordered or new.unit_cost_sen is distinct from old.unit_cost_sen
       or new.line_total_sen is distinct from old.line_total_sen or new.po_id is distinct from old.po_id then
      raise exception 'rejected: only a draft can be edited';
    end if;
    return new;
  end if;
  if v_status is distinct from 'draft' then
    raise exception 'rejected: only a draft can be edited';
  end if;
  if tg_op = 'INSERT' and new.qty_received <> 0 then
    raise exception 'rejected: a new line has nothing received';
  end if;
  if tg_op = 'UPDATE' and new.qty_received is distinct from old.qty_received then
    raise exception 'rejected: a draft has nothing received';
  end if;
  -- The line total is the server's: qty x cost as one amount, rounded once.
  if tg_op <> 'DELETE' then
    new.line_total_sen := app.movement_cost_sen(new.qty_ordered, new.unit_cost_sen, new.sold_by);
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end
$$;
create trigger ac_po_line_guard before insert or update or delete on purchase_order_lines for each row execute function app.po_line_guard();

-- Receipts are documents: never changed, never deleted.
create function app.receipt_immutable() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  raise exception 'rejected: a receipt is never changed or deleted';
end
$$;
create trigger ac_receipt_immutable before update or delete on purchase_receipts for each row execute function app.receipt_immutable();
create trigger ac_receipt_line_immutable before update or delete on purchase_receipt_lines for each row execute function app.receipt_immutable();

revoke all on function app.po_guard(), app.po_line_guard(), app.receipt_immutable() from public, anon, authenticated;
