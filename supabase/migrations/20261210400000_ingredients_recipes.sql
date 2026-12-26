-- Ingredients, their stock ledger, recipes.
--
-- Back-office only: nothing here is in change_log, so a tablet never pulls an ingredient, a recipe or a cost. (The one thing a
-- tablet learns is variants.made_to_order, a plain flag with no ingredient data: see 20261210400200.) Nothing is written by an
-- API role directly: the back office reads these tables (row-level security plus a permission) and writes through RPCs.
--
-- Ingredient stock is the SUM of ingredient_movements per outlet and ingredient, in whole base units (g, ml or piece). There is
-- no stored total. Cost is never held per base unit: an ingredient carries the cost of ONE PURCHASE UNIT (for example RM 85.00 for
-- a 25 kg bag = 25000 g) and the size of that unit in base units, so the exact cost of any quantity is qty x cost / size, rounded
-- once, at the end, to the sen.

-- ---------------------------------------------------------------------------
-- Ingredients
-- ---------------------------------------------------------------------------
create table ingredients (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops (id),
  name text not null check (btrim(name) <> '' and char_length(name) <= 120),
  code text not null default '' check (char_length(code) <= 40),
  base_unit text not null check (base_unit in ('g', 'ml', 'piece')),
  -- In base units, shared by every outlet (like a variant's low-stock level).
  low_stock_threshold integer not null default 0 check (low_stock_threshold >= 0),
  -- "25 kg bag": the unit it is bought in, how many base units that is (a whole number), and what one of them costs.
  purchase_unit_name text not null default '' check (char_length(purchase_unit_name) <= 60),
  purchase_unit_size integer not null default 1 check (purchase_unit_size >= 1 and purchase_unit_size <= 100000000),
  cost_per_purchase_unit_sen integer not null default 0 check (cost_per_purchase_unit_sen >= 0 and cost_per_purchase_unit_sen <= 100000000),
  -- Switched off instead of deleted once used. A switched-off ingredient keeps deducting from recipes that already name it.
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (shop_id, id)
);
create unique index ingredients_shop_name_idx on ingredients (shop_id, lower(btrim(name)));
create unique index ingredients_shop_code_idx on ingredients (shop_id, lower(btrim(code))) where btrim(code) <> '';

-- ---------------------------------------------------------------------------
-- The ledger. qty is signed, in whole base units. A server deduction names its cause in source_ref (unique per ingredient),
-- so the same cause can never deduct twice, whatever replays.
-- ---------------------------------------------------------------------------
create table ingredient_movements (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops (id),
  outlet_id uuid not null,
  ingredient_id uuid not null,
  type text not null check (type in ('supplier_in', 'sale_use', 'bake_use', 'void_return', 'disposal', 'adjustment')),
  qty integer not null check (qty <> 0),
  -- The item a use or return was for (sale_use, bake_use, void_return).
  variant_id text null,
  -- supplier_in only: how many purchase units, what one cost, and how big one was, so the cost of the receipt stays exact.
  purchase_qty integer null check (purchase_qty is null or purchase_qty >= 1),
  purchase_unit_cost_sen integer null check (purchase_unit_cost_sen is null or purchase_unit_cost_sen >= 0),
  pack_size integer null check (pack_size is null or pack_size >= 1),
  -- What a server deduction came from ('sm:<stock movement id>', 'rl:<refund id>:<sale line id>'); null for a manual entry.
  source_ref text null check (source_ref is null or char_length(source_ref) <= 200),
  -- The sale, refund, pre-order, receipt or stock-in this belongs to.
  ref text null,
  reason text not null default '' check (char_length(reason) <= 300),
  supplier_name text null,
  -- Makes a manual entry safe to retry.
  request_id text null check (request_id is null or (btrim(request_id) <> '' and char_length(request_id) <= 80)),
  created_by uuid null references auth.users (id) on delete set null,
  created_by_label text not null default '',
  created_at timestamptz not null default now(),
  unique (shop_id, id),
  unique (shop_id, request_id),
  constraint ingredient_movements_outlet_id_fkey foreign key (shop_id, outlet_id) references outlets (shop_id, id),
  constraint ingredient_movements_ingredient_id_fkey foreign key (shop_id, ingredient_id) references ingredients (shop_id, id),
  constraint ingredient_movements_variant_id_fkey foreign key (shop_id, variant_id) references variants (shop_id, id),
  constraint ingredient_movements_sign_check check (
    case type when 'supplier_in' then qty > 0 when 'void_return' then qty > 0 when 'sale_use' then qty < 0
              when 'bake_use' then qty < 0 when 'disposal' then qty < 0 else true end)
);
create unique index ingredient_movements_source_idx on ingredient_movements (shop_id, source_ref, ingredient_id) where source_ref is not null;
create index ingredient_movements_stock_idx on ingredient_movements (shop_id, outlet_id, ingredient_id);
create index ingredient_movements_created_idx on ingredient_movements (shop_id, created_at);

-- A ledger is never edited or deleted (a correction is a new adjustment).
create function app.ingredient_ledger_immutable() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  raise exception 'rejected: an ingredient movement is never changed or deleted';
end
$$;
create trigger ac_ingredient_movement_immutable before update or delete on ingredient_movements
  for each row execute function app.ingredient_ledger_immutable();

-- ---------------------------------------------------------------------------
-- Recipes: one per variant, so a variant can never use ingredients both when baked and when sold.
-- ---------------------------------------------------------------------------
create table recipes (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops (id),
  variant_id text not null,
  -- The batch makes this many pieces; for a weighed variant, this many GRAMS (its stock is in grams).
  yield_qty integer not null check (yield_qty >= 1 and yield_qty <= 100000000),
  -- 'when_baked': deducted when finished goods are added by a baked-in stock-in.
  -- 'when_sold':  made to order: deducted when the sale (or the pre-order collection) reaches the server.
  use_mode text not null check (use_mode in ('when_baked', 'when_sold')),
  note text not null default '' check (char_length(note) <= 500),
  -- Bumped by every change; the rounding remainders (ingredient_use_carry) belong to one version.
  version integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (shop_id, id),
  unique (shop_id, variant_id),
  constraint recipes_variant_id_fkey foreign key (shop_id, variant_id) references variants (shop_id, id)
);

create table recipe_lines (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops (id),
  recipe_id uuid not null,
  ingredient_id uuid not null,
  -- Base units of the ingredient in ONE batch (the recipe's yield).
  qty integer not null check (qty >= 1 and qty <= 100000000),
  unique (shop_id, id),
  unique (shop_id, recipe_id, ingredient_id),
  constraint recipe_lines_recipe_id_fkey foreign key (shop_id, recipe_id) references recipes (shop_id, id) on delete cascade,
  constraint recipe_lines_ingredient_id_fkey foreign key (shop_id, ingredient_id) references ingredients (shop_id, id)
);

-- The part of a batch not yet turned into whole base units, per outlet, item and ingredient (see 20261210400200). Server only.
create table ingredient_use_carry (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops (id),
  outlet_id uuid not null,
  variant_id text not null,
  ingredient_id uuid not null,
  recipe_version integer not null,
  -- In units of 1/yield of a base unit: always >= 0 and < the recipe's yield.
  carry bigint not null default 0 check (carry >= 0),
  unique (shop_id, id),
  unique (shop_id, outlet_id, variant_id, ingredient_id),
  constraint ingredient_use_carry_outlet_id_fkey foreign key (shop_id, outlet_id) references outlets (shop_id, id),
  constraint ingredient_use_carry_variant_id_fkey foreign key (shop_id, variant_id) references variants (shop_id, id),
  constraint ingredient_use_carry_ingredient_id_fkey foreign key (shop_id, ingredient_id) references ingredients (shop_id, id)
);

-- ---------------------------------------------------------------------------
-- A made-to-order flag on the variant, kept by recipe saves. It is the only thing a tablet learns (so its stock list shows no
-- false "Negative"); it holds no ingredient, cost or supplier data.
-- ---------------------------------------------------------------------------
alter table variants add column made_to_order boolean not null default false;

-- ---------------------------------------------------------------------------
-- Tenancy plumbing: stamp, write gate, row-level security, reads need a permission
-- ---------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array['ingredients', 'ingredient_movements', 'recipes', 'recipe_lines', 'ingredient_use_carry'] loop
    execute format('create trigger aa_stamp_shop before insert or update on %I for each row execute function app.stamp_shop()', t);
    execute format('create trigger ab_assert_writable before insert or update or delete on public.%I
                      for each row execute function app.writable_trigger()', t);
    execute format('alter table %I enable row level security', t);
    execute format('revoke all on %I from public, anon, authenticated', t);
  end loop;
  foreach t in array array['ingredients', 'ingredient_movements', 'recipes', 'recipe_lines'] loop
    execute format('create policy shop_isolation on %I for select to authenticated
                    using (shop_id = (select app.active_shop_id()) and shop_id = any ((select app.admin_shop_ids())::uuid[]))', t);
    execute format('grant select on %I to authenticated', t);
  end loop;
end
$$;
-- Ingredients (names, units, costs): whoever manages stock, the catalogue (recipes) or purchasing needs them.
create policy ingredient_read on ingredients as restrictive for select to authenticated
  using ((select app.has_bo_permission('stock')) or (select app.has_bo_permission('catalog')) or (select app.has_bo_permission('purchasing')));
-- The ledger: stock and reports.
create policy ingredient_movement_read on ingredient_movements as restrictive for select to authenticated
  using ((select app.has_bo_permission('stock')) or (select app.has_bo_permission('reports')));
-- Recipes: the catalogue (and stock, which sees what is made to order).
create policy recipe_read on recipes as restrictive for select to authenticated
  using ((select app.has_bo_permission('catalog')) or (select app.has_bo_permission('stock')));
create policy recipe_line_read on recipe_lines as restrictive for select to authenticated
  using ((select app.has_bo_permission('catalog')) or (select app.has_bo_permission('stock')));
-- (ingredient_use_carry: row-level security on, no policy and no grant: only the server functions touch it.)

-- ---------------------------------------------------------------------------
-- Audit: ingredient definition changes are audited by trigger (names and settings are recorded); recipe changes and manual
-- stock entries are audited by their RPCs, which can say what changed in words.
-- ---------------------------------------------------------------------------
create trigger zz_audit after insert or update or delete on ingredients
  for each row execute function app.audit_generic('ingredient', 'ingredient',
    'id,name,code,base_unit,low_stock_threshold,purchase_unit_name,purchase_unit_size,cost_per_purchase_unit_sen,active');

-- ---------------------------------------------------------------------------
-- Rules that hold however the rows are written
-- ---------------------------------------------------------------------------
-- The base unit is the unit every quantity was counted in: it cannot change once anything uses the ingredient.
create function app.ingredient_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_op = 'UPDATE' and new.base_unit is distinct from old.base_unit and (
       exists (select 1 from ingredient_movements m where m.shop_id = old.shop_id and m.ingredient_id = old.id)
    or exists (select 1 from recipe_lines l where l.shop_id = old.shop_id and l.ingredient_id = old.id)) then
    raise exception 'rejected: the unit cannot change once the ingredient is used; switch it off and add a new one';
  end if;
  return new;
end
$$;
create trigger ac_ingredient_guard before update on ingredients for each row execute function app.ingredient_guard();
revoke all on function app.ingredient_guard(), app.ingredient_ledger_immutable() from public, anon, authenticated;
