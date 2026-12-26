-- Stock-takes (count sheets). Tables and rules; the RPCs are the next migration.
--
-- A stock-take is a count sheet for ONE outlet: all items, or the items of chosen categories. It is a document
-- (ST-0001 and up, per shop) with a status: draft (being counted; saved part-way, continued by anyone with the `stock` permission),
-- posted (the variance was written as adjustment movements; never edited again) or cancelled.
--
-- METHOD: people keep selling during a count, so a line is NOT compared with the stock at the moment of posting. When a count is
-- saved the server records, with it, what the outlet's system stock was at that moment (`expected_qty`). The variance of a line is
-- counted - expected_at_count, and posting writes exactly that as an adjustment. Sales made after a line was counted therefore
-- stay sales: the adjustment corrects the miscount only. Sales made before the line was counted are already in the expected figure.
-- A line that is counted again takes a fresh snapshot; saving the same count again changes nothing. A line nobody counted is never
-- treated as zero: posting lists it and leaves it alone.
--
-- Lines are never read by the API roles directly (no grant): the back office reads them through bo_stocktake_get, which leaves the
-- expected quantity out of a blind count while it is still a draft.

create table stocktake_counters (
  shop_id uuid primary key references shops (id),
  last_no integer not null default 0 check (last_no >= 0)
);

create table stock_takes (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops (id),
  -- ST-0001 and up, per shop.
  take_no integer not null check (take_no >= 1),
  request_id text null check (request_id is null or (btrim(request_id) <> '' and char_length(request_id) <= 80)),
  outlet_id uuid not null,
  -- 'all' items, or the chosen categories (named in scope_label; the lines say which items).
  scope text not null default 'all' check (scope in ('all', 'categories')),
  scope_label text not null default '' check (char_length(scope_label) <= 500),
  -- The counter does not see the expected quantity while the sheet is a draft.
  blind boolean not null default false,
  remark text not null default '' check (char_length(remark) <= 1000),
  status text not null default 'draft' check (status in ('draft', 'posted', 'cancelled')),
  -- Bumped by every change to the sheet or its counts: the poster confirms the version they reviewed.
  version integer not null default 1,
  created_by uuid null references auth.users (id) on delete set null,
  created_by_label text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- Posting
  posted_at timestamptz null,
  posted_by_label text not null default '',
  post_request_id text null check (post_request_id is null or (btrim(post_request_id) <> '' and char_length(post_request_id) <= 80)),
  -- What was posted (worked out by the server at posting).
  posted_counted integer not null default 0,
  posted_uncounted integer not null default 0,
  posted_adjusted integer not null default 0,
  posted_variance_sen bigint not null default 0,
  posted_gain_sen bigint not null default 0,
  posted_loss_sen bigint not null default 0,
  -- Cancelling
  cancelled_at timestamptz null,
  cancelled_by_label text not null default '',
  cancel_reason text not null default '' check (char_length(cancel_reason) <= 200),
  unique (shop_id, id),
  unique (shop_id, take_no),
  unique (shop_id, request_id),
  constraint stock_takes_outlet_fkey foreign key (shop_id, outlet_id) references outlets (shop_id, id)
);
create index stock_takes_shop_status_idx on stock_takes (shop_id, status);
create index stock_takes_shop_created_idx on stock_takes (shop_id, created_at desc);
create index stock_takes_outlet_idx on stock_takes (shop_id, outlet_id);

create table stock_take_lines (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops (id),
  stocktake_id uuid not null,
  line_no integer not null check (line_no >= 1),
  line_kind text not null default 'variant',
  variant_id text null,
  description text not null default '' check (char_length(description) <= 300),
  category_name text not null default '' check (char_length(category_name) <= 120),
  sold_by text not null default 'unit' check (sold_by in ('unit', 'kg', '100g')),
  -- The variant's cost when the line was last counted (the sheet's cost until then): the variance is valued at it.
  unit_cost_sen integer not null default 0 check (unit_cost_sen >= 0),
  -- Null = not counted. Stock base units: pieces, or grams for a weighed variant.
  counted_qty integer null check (counted_qty is null or counted_qty >= 0),
  -- The outlet's system stock at the moment this count was saved (null until counted).
  expected_qty integer null,
  counted_at timestamptz null,
  counted_by_label text not null default '',
  note text not null default '' check (char_length(note) <= 200),
  -- Set when posted: counted - expected, and the movement it wrote (null movement = no variance).
  variance_qty integer null,
  adjustment_movement text null,
  unique (shop_id, id),
  unique (shop_id, stocktake_id, line_no),
  constraint stock_take_lines_stocktake_fkey foreign key (shop_id, stocktake_id) references stock_takes (shop_id, id),
  constraint stock_take_lines_variant_fkey foreign key (shop_id, variant_id) references variants (shop_id, id),
  constraint stock_take_lines_kind_check check (line_kind = 'variant' and variant_id is not null),
  constraint stock_take_lines_counted_check check ((counted_qty is null) = (expected_qty is null) and (counted_qty is null) = (counted_at is null))
);
create unique index stock_take_lines_variant_key on stock_take_lines (shop_id, stocktake_id, variant_id) where variant_id is not null;

do $$
declare
  t text;
begin
  foreach t in array array['stocktake_counters', 'stock_takes', 'stock_take_lines'] loop
    execute format('create trigger aa_stamp_shop before insert or update on %I for each row execute function app.stamp_shop()', t);
    execute format('create trigger ab_assert_writable before insert or update or delete on public.%I
                      for each row execute function app.writable_trigger()', t);
    execute format('alter table %I enable row level security', t);
    execute format('revoke all on %I from public, anon, authenticated', t);
  end loop;
  -- Only the sheet's header is readable by the API roles (the lines hold the expected quantities of a blind count).
  create policy shop_isolation on stock_takes for select to authenticated
    using (shop_id = (select app.active_shop_id()) and shop_id = any ((select app.admin_shop_ids())::uuid[]));
  create policy stock_read on stock_takes as restrictive for select to authenticated using ((select app.has_bo_permission('stock')));
  grant select on stock_takes to authenticated;
end
$$;

-- ---------------------------------------------------------------------------
-- Rules that hold however the rows are written
-- ---------------------------------------------------------------------------
-- The sheet: number, outlet and origin never change; draft -> posted | cancelled only; a posted or cancelled sheet never changes.
create function app.stocktake_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'rejected: a stock-take is cancelled, never deleted';
  end if;
  if new.take_no is distinct from old.take_no or new.request_id is distinct from old.request_id or new.created_at is distinct from old.created_at
     or new.created_by is distinct from old.created_by or new.outlet_id is distinct from old.outlet_id or new.blind is distinct from old.blind
     or new.scope is distinct from old.scope then
    raise exception 'rejected: the number, outlet and origin of a stock-take cannot change';
  end if;
  if old.status <> 'draft' then
    raise exception 'rejected: a % stock-take cannot be edited', old.status;
  end if;
  return new;
end
$$;
create trigger ac_stocktake_guard before update or delete on stock_takes for each row execute function app.stocktake_guard();

-- Lines: changed only while the sheet is a draft. Once posted a line is final.
create function app.stocktake_line_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_status text;
  v_shop uuid := coalesce(new.shop_id, old.shop_id);
  v_take uuid := coalesce(new.stocktake_id, old.stocktake_id);
begin
  select status into v_status from stock_takes where shop_id = v_shop and id = v_take;
  if v_status is distinct from 'draft' then
    raise exception 'rejected: a posted or cancelled stock-take cannot be edited';
  end if;
  if tg_op = 'UPDATE' and (new.variant_id is distinct from old.variant_id or new.stocktake_id is distinct from old.stocktake_id
                           or new.line_no is distinct from old.line_no) then
    raise exception 'rejected: a count line keeps its item';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end
$$;
create trigger ac_stocktake_line_guard before insert or update or delete on stock_take_lines for each row execute function app.stocktake_line_guard();

revoke all on function app.stocktake_guard(), app.stocktake_line_guard() from public, anon, authenticated;
