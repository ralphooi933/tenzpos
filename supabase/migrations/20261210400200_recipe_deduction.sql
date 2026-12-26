-- The server takes ingredients out of stock when the finished goods move.
--
-- The tablet sends no ingredient amount and knows no recipe. The server decides, inside the same transaction that writes the
-- finished-goods movement, from the movement's own outlet (the outlet is stamped by ab_outlet_stamp, never taken from the payload).
-- The hooks are row triggers, so every path that writes the ledger is covered (a tablet sale, a baked-in stock-in, a pre-order
-- collection, the back office) and none can forget:
--
--   stock_movements AFTER INSERT   baked_in  (qty > 0)        -> recipe 'when_baked'  -> bake_use
--                                  sale, preorder_collect     -> recipe 'when_sold'   -> sale_use   (a pre-order is used when COLLECTED)
--   refund_lines    AFTER INSERT   a VOID (refunds.is_void)   -> recipe 'when_sold'   -> void_return (a refund does not return anything)
--
-- A repeated sync cannot deduct twice: begin_action answers a repeated action before any handler runs, a stock movement id is a
-- primary key, and every deduction is keyed by source_ref ('sm:<movement id>' or 'rl:<refund id>:<sale line id>'), unique per
-- ingredient.
--
-- ROUNDING. Stock is whole base units but a piece of a recipe is rarely a whole number of them (a 12-roll batch with 500 g of flour
-- is 41.67 g a roll). Rounding each sale line would drift (100 sales of 1 roll would take 4,200 g, one sale of 100 rolls 4,167 g).
-- Instead, for each outlet, item and ingredient, the server keeps the fraction not yet deducted: `carry`, counted in units of
-- 1/yield of a base unit, always from 0 to yield - 1. For q finished units:
--     total   = carry + q x recipe qty
--     deduct  = floor(total / yield)           (a whole number of base units, written to the ledger)
--     carry   = total - deduct x yield         (kept for next time)
-- So the ledger always holds floor(all units x qty / yield): the sum is the same however the units were split into sales (100 sales
-- of 1 equal 1 sale of 100 exactly), and no sale is ever more than one base unit away from the exact figure. A void is the same
-- sum with q negative (the floor of a negative total is a return), so a void straight after a sale puts back exactly what it took.
-- Rounding is per ingredient line, never per gram of cost. Editing a recipe starts a new version and the remainders start again from
-- zero (they belong to one set of figures; the loss is under one base unit per ingredient per outlet).

-- ---------------------------------------------------------------------------
-- Is the variant made to order? (A recipe in 'when_sold' mode.)  Stock alerts leave such a variant out: see below.
-- ---------------------------------------------------------------------------
create function app.is_made_to_order(p_shop uuid, p_variant text) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select exists (select 1 from recipes r where r.shop_id = p_shop and r.variant_id = p_variant and r.use_mode = 'when_sold')
$$;
revoke all on function app.is_made_to_order(uuid, text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- The deduction itself. p_qty is the finished units (pieces, or grams of a weighed variant) the recipe is used for: positive uses
-- ingredients, negative returns them. Does nothing when the variant has no recipe in p_mode.
-- ---------------------------------------------------------------------------
create function app.ingredient_consume(
  p_shop uuid, p_outlet uuid, p_variant text, p_mode text, p_qty bigint, p_type text, p_source text, p_ref text, p_at timestamptz
) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  r recipes;
  l record;
  c ingredient_use_carry;
  v_total numeric;
  v_used bigint;
begin
  if p_qty = 0 then
    return;
  end if;
  select * into r from recipes where shop_id = p_shop and variant_id = p_variant and use_mode = p_mode;
  if not found then
    return;
  end if;
  for l in select rl.ingredient_id, rl.qty from recipe_lines rl where rl.shop_id = p_shop and rl.recipe_id = r.id order by rl.ingredient_id loop
    -- The remainder of this outlet, item and ingredient. (The row is locked for the rest of the transaction.)
    insert into ingredient_use_carry (shop_id, outlet_id, variant_id, ingredient_id, recipe_version, carry)
    values (p_shop, p_outlet, p_variant, l.ingredient_id, r.version, 0)
    on conflict (shop_id, outlet_id, variant_id, ingredient_id) do nothing;
    select * into c from ingredient_use_carry
     where shop_id = p_shop and outlet_id = p_outlet and variant_id = p_variant and ingredient_id = l.ingredient_id for update;
    if c.recipe_version <> r.version then
      c.carry := 0;
    end if;
    v_total := c.carry::numeric + p_qty::numeric * l.qty;
    v_used := floor(v_total / r.yield_qty)::bigint;
    update ingredient_use_carry
       set carry = (v_total - v_used::numeric * r.yield_qty)::bigint, recipe_version = r.version
     where id = c.id;
    if v_used <> 0 then
      -- The ledger is signed stock: using ingredients is negative, a return positive.
      insert into ingredient_movements (shop_id, outlet_id, ingredient_id, type, qty, variant_id, source_ref, ref, created_at, created_by_label)
      values (p_shop, p_outlet, l.ingredient_id, p_type, (-v_used)::integer, p_variant, p_source, p_ref, p_at, 'server')
      on conflict (shop_id, source_ref, ingredient_id) where source_ref is not null do nothing;
    end if;
  end loop;
end
$$;
revoke all on function app.ingredient_consume(uuid, uuid, text, text, bigint, text, text, text, timestamptz) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Finished goods move -> ingredients move
-- ---------------------------------------------------------------------------
create function app.stock_movement_ingredients() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.type = 'baked_in' and new.qty > 0 then
    perform app.ingredient_consume(new.shop_id, new.outlet_id, new.variant_id, 'when_baked', new.qty::bigint, 'bake_use', 'sm:' || new.id, new.ref_id, new.created_at);
  elsif new.type in ('sale', 'preorder_collect') and new.qty < 0 then
    perform app.ingredient_consume(new.shop_id, new.outlet_id, new.variant_id, 'when_sold', (-new.qty)::bigint, 'sale_use', 'sm:' || new.id, new.ref_id, new.created_at);
  end if;
  return null;
end
$$;
create trigger zz_ingredients after insert on stock_movements for each row execute function app.stock_movement_ingredients();
revoke all on function app.stock_movement_ingredients() from public, anon, authenticated;

-- A void gives back what the sale took, at the outlet that took it. Only when the sale's goods actually left stock (a paid
-- pre-order that was never collected used nothing), and a weighed line returns its grams. A refund (is_void false) returns nothing:
-- the food was made. The recipe in force now decides how much (the remainder method above makes it exact when it has not changed).
create function app.refund_line_ingredients() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  rf refunds;
  sl sale_lines;
  s sales;
  v_outlet uuid;
begin
  select * into rf from refunds where shop_id = new.shop_id and id = new.refund_id;
  if not found or not rf.is_void then
    return null;
  end if;
  select * into sl from sale_lines where shop_id = new.shop_id and id = new.sale_line_id;
  select * into s from sales where shop_id = new.shop_id and id = rf.sale_id;
  select m.outlet_id into v_outlet
    from stock_movements m
   where m.shop_id = new.shop_id and m.variant_id = sl.variant_id
     and ((m.type = 'sale' and m.ref_id = s.id) or (m.type = 'preorder_collect' and s.preorder_id is not null and m.ref_id = s.preorder_id))
   order by m.created_at, m.id limit 1;
  if v_outlet is null then
    return null;
  end if;
  perform app.ingredient_consume(new.shop_id, v_outlet, sl.variant_id, 'when_sold', -coalesce(sl.weight_g, new.qty)::bigint, 'void_return',
                                 'rl:' || new.refund_id || ':' || new.sale_line_id, rf.id, rf.created_at);
  return null;
end
$$;
create trigger zz_ingredients after insert on refund_lines for each row execute function app.refund_line_ingredients();
revoke all on function app.refund_line_ingredients() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Made-to-order variants and finished-goods stock.
--
-- RULE: a made-to-order ('when_sold') variant has no finished-goods stock to count. Its sales and refunds still write ordinary stock
-- movements (reports, history and the tablet are unchanged), but the number they add up to means nothing, so every low-stock and
-- negative-stock alert leaves the variant out: the daily report (here), the back-office dashboard, stock list and reorder
-- suggestions (the app reads variants.made_to_order), and the tablet's stock list. Its ingredients are what run out, and they
-- have their own low and negative alerts. Stock-in and adjustment of the item itself are still accepted and change nothing else.
-- ---------------------------------------------------------------------------
select app.patch_function_text('public.report_snapshot(uuid,date,timestamptz)'::regprocedure,
$f$from stock_levels_by_outlet l where l.shop_id = p_shop and l.active and l.low and l.on_hand >= 0$f$,
$f$from stock_levels_by_outlet l where l.shop_id = p_shop and l.active and l.low and l.on_hand >= 0
          and not app.is_made_to_order(l.shop_id, l.variant_id)$f$);
select app.patch_function_text('public.report_snapshot(uuid,date,timestamptz)'::regprocedure,
$f$from stock_levels_by_outlet l where l.shop_id = p_shop and l.active and l.on_hand < 0$f$,
$f$from stock_levels_by_outlet l where l.shop_id = p_shop and l.active and l.on_hand < 0
          and not app.is_made_to_order(l.shop_id, l.variant_id)$f$);

select app.apply_permission_gates();
