-- A void returns exactly what the sale took, and a sale reads its recipe under a lock.
--
-- ingredient_use_log keeps, for every deduction or void-return, the figures it was computed from (recipe version, yield, the
-- ingredient's qty, the finished units and the whole base units written to the ledger). A void no longer recomputes from the
-- CURRENT recipe: it reads the log rows of the sale's own movements ('sm:<movement id>').
--   - recipe unchanged since the sale (same version as the remainder row): the same remainder method as before, with the
--     recipe figures of the sale, so the ledger still holds floor(all units x qty / yield).
--   - recipe edited, switched to 'when baked' or removed since: the amount the sale took comes back as it was (in proportion
--     to the units voided); the remainder is left alone (a new version starts its remainders again anyway).
-- The log also makes a repeated deduction a no-op BEFORE the remainder moves.

create table ingredient_use_log (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops (id),
  source_ref text not null,
  outlet_id uuid not null,
  variant_id text not null,
  ingredient_id uuid not null,
  recipe_version integer not null,
  yield_qty integer not null,
  recipe_qty integer not null,
  units bigint not null,   -- finished units (negative for a void)
  used bigint not null,    -- whole base units taken from stock (negative for a return)
  unique (shop_id, id),
  unique (shop_id, source_ref, ingredient_id),
  constraint ingredient_use_log_outlet_id_fkey foreign key (shop_id, outlet_id) references outlets (shop_id, id),
  constraint ingredient_use_log_variant_id_fkey foreign key (shop_id, variant_id) references variants (shop_id, id),
  constraint ingredient_use_log_ingredient_id_fkey foreign key (shop_id, ingredient_id) references ingredients (shop_id, id)
);
create trigger aa_stamp_shop before insert or update on ingredient_use_log for each row execute function app.stamp_shop();
create trigger ab_assert_writable before insert or update or delete on public.ingredient_use_log
  for each row execute function app.writable_trigger();
alter table ingredient_use_log enable row level security;
revoke all on ingredient_use_log from public, anon, authenticated;

create or replace function app.ingredient_consume(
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
  -- Share-lock the recipe row: an edit (which updates it) waits for this sale, and this sale waits for an edit in progress, so the
  -- recipe and its version are read together with the remainder they belong to.
  select * into r from recipes where shop_id = p_shop and variant_id = p_variant and use_mode = p_mode for share;
  if not found then
    return;
  end if;
  for l in select rl.ingredient_id, rl.qty from recipe_lines rl where rl.shop_id = p_shop and rl.recipe_id = r.id order by rl.ingredient_id loop
    insert into ingredient_use_carry (shop_id, outlet_id, variant_id, ingredient_id, recipe_version, carry)
    values (p_shop, p_outlet, p_variant, l.ingredient_id, r.version, 0)
    on conflict (shop_id, outlet_id, variant_id, ingredient_id) do nothing;
    select * into c from ingredient_use_carry
     where shop_id = p_shop and outlet_id = p_outlet and variant_id = p_variant and ingredient_id = l.ingredient_id for update;
    -- Already done for this cause: nothing moves, not even the remainder.
    if exists (select 1 from ingredient_use_log where shop_id = p_shop and source_ref = p_source and ingredient_id = l.ingredient_id) then
      continue;
    end if;
    if c.recipe_version <> r.version then
      c.carry := 0;
    end if;
    v_total := c.carry::numeric + p_qty::numeric * l.qty;
    v_used := floor(v_total / r.yield_qty)::bigint;
    update ingredient_use_carry
       set carry = (v_total - v_used::numeric * r.yield_qty)::bigint, recipe_version = r.version
     where id = c.id;
    insert into ingredient_use_log (shop_id, source_ref, outlet_id, variant_id, ingredient_id, recipe_version, yield_qty, recipe_qty, units, used)
    values (p_shop, p_source, p_outlet, p_variant, l.ingredient_id, r.version, r.yield_qty, l.qty, p_qty, v_used);
    if v_used <> 0 then
      insert into ingredient_movements (shop_id, outlet_id, ingredient_id, type, qty, variant_id, source_ref, ref, created_at, created_by_label)
      values (p_shop, p_outlet, l.ingredient_id, p_type, (-v_used)::integer, p_variant, p_source, p_ref, p_at, 'server')
      on conflict (shop_id, source_ref, ingredient_id) where source_ref is not null do nothing;
    end if;
  end loop;
end
$$;
revoke all on function app.ingredient_consume(uuid, uuid, text, text, bigint, text, text, text, timestamptz) from public, anon, authenticated;

create or replace function app.refund_line_ingredients() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  rf refunds;
  sl sale_lines;
  s sales;
  g record;
  c ingredient_use_carry;
  v_q bigint;
  v_source text;
  v_total numeric;
  v_used bigint;
begin
  select * into rf from refunds where shop_id = new.shop_id and id = new.refund_id;
  if not found or not rf.is_void then
    return null;
  end if;
  select * into sl from sale_lines where shop_id = new.shop_id and id = new.sale_line_id;
  select * into s from sales where shop_id = new.shop_id and id = rf.sale_id;
  v_source := 'rl:' || new.refund_id || ':' || new.sale_line_id;
  v_q := coalesce(sl.weight_g, new.qty)::bigint;
  -- What the sale's own goods movements took, per ingredient, from the log.
  for g in
    select u.ingredient_id, u.outlet_id, sum(u.units) as su, sum(u.used) as sused,
           max(u.recipe_version) as ver, max(u.yield_qty) as yld, max(u.recipe_qty) as rq
      from ingredient_use_log u
     where u.shop_id = new.shop_id and u.variant_id = sl.variant_id and u.units > 0
       and u.source_ref in (
         select 'sm:' || m.id from stock_movements m
          where m.shop_id = new.shop_id and m.variant_id = sl.variant_id
            and ((m.type = 'sale' and m.ref_id = s.id) or (m.type = 'preorder_collect' and s.preorder_id is not null and m.ref_id = s.preorder_id)))
     group by u.ingredient_id, u.outlet_id
     order by u.ingredient_id
  loop
    if g.su <= 0 or exists (select 1 from ingredient_use_log where shop_id = new.shop_id and source_ref = v_source and ingredient_id = g.ingredient_id) then
      continue;
    end if;
    select * into c from ingredient_use_carry
     where shop_id = new.shop_id and outlet_id = g.outlet_id and variant_id = sl.variant_id and ingredient_id = g.ingredient_id for update;
    if found and c.recipe_version = g.ver then
      -- Same recipe as the sale: the remainder method with the sale's figures (a void straight after a sale is exact).
      v_total := c.carry::numeric - least(v_q, g.su)::numeric * g.rq;
      v_used := floor(v_total / g.yld)::bigint;
      update ingredient_use_carry set carry = (v_total - v_used::numeric * g.yld)::bigint where id = c.id;
    else
      -- The recipe changed or went: give back what the sale took, in proportion to the units voided.
      v_used := -floor(g.sused::numeric * least(v_q, g.su) / g.su)::bigint;
    end if;
    insert into ingredient_use_log (shop_id, source_ref, outlet_id, variant_id, ingredient_id, recipe_version, yield_qty, recipe_qty, units, used)
    values (new.shop_id, v_source, g.outlet_id, sl.variant_id, g.ingredient_id, g.ver, g.yld, g.rq, -least(v_q, g.su), v_used);
    if v_used <> 0 then
      insert into ingredient_movements (shop_id, outlet_id, ingredient_id, type, qty, variant_id, source_ref, ref, created_at, created_by_label)
      values (new.shop_id, g.outlet_id, g.ingredient_id, 'void_return', (-v_used)::integer, sl.variant_id, v_source, rf.id, rf.created_at, 'server')
      on conflict (shop_id, source_ref, ingredient_id) where source_ref is not null do nothing;
    end if;
  end loop;
  return null;
end
$$;
revoke all on function app.refund_line_ingredients() from public, anon, authenticated;

select app.apply_permission_gates();
