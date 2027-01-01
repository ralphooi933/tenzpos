import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addShop, addUser, as, DEFAULT_SHOP, sharedServer } from './harness';
import * as fx from './fixtures';
import { approve, line, movement, preorder, preorderAction, refundAction, resetReceipts, saleAction, shift, stockAction, type Json } from './fixtures';

/*
 * Ingredients and recipes (stage 4c): the ledger, both use modes, void versus refund, retries, weighed variants, rounding,
 * outlets, tenants, permissions, purchase orders. Fixtures: variant v1 (loaf), vbun (RM5.00, a unit variant), vscoop (weighed,
 * RM18.00/kg). Ingredients: flour (g, 25 kg bag at RM85), sugar (g, 1 kg bag at RM4.50), milk (ml, 1 L carton at RM6).
 */
let db: PGlite;
let owner: string;
let t1: string;
let t2: string;
let A: string;
let B: string;
let flour: string;
let sugar: string;
let milk: string;
const server = sharedServer({ supabaseDefaults: true });

const rows = async <T = Json>(sql: string, params: unknown[] = []): Promise<T[]> => (await db.query<T>(sql, params)).rows;
const one = <T = Json>(sql: string, params: unknown[] = []) => fx.one<T>(db, sql, params);
const call = <T = Json>(user: string, fn: string, p: unknown): Promise<T> =>
  as(db, user, async (tx) => (await tx.query<{ r: T }>(`select ${fn}($1::jsonb) as r`, [JSON.stringify(p)])).rows[0]!.r);
const fail = (user: string, fn: string, p: unknown): Promise<string> => call(user, fn, p).then(() => 'did not fail', (e: Error) => e.message);
const push = (user: string, fn: string, p: Json) => fx.push(db, user, fn, p);

const saveIng = async (name: string, base_unit: string, over: Json = {}, user = owner): Promise<string> =>
  (await call<{ id: string }>(user, 'bo_ingredient_save', { name, base_unit, ...over })).id;
const saveRecipe = (variant: string, yieldQty: number, mode: string, lines: Array<[string, number]>, over: Json = {}, user = owner) =>
  call<{ id: string; version: number; unchanged: boolean }>(user, 'bo_recipe_save', {
    variant_id: variant, yield_qty: yieldQty, use_mode: mode, lines: lines.map(([ingredient_id, qty]) => ({ ingredient_id, qty })), ...over,
  });
/** An ingredient's stock: at one outlet, or in all. */
const stock = async (ing: string, outlet?: string): Promise<number> =>
  Number((await one<{ n: string }>(
    `select coalesce(sum(qty), 0) as n from ingredient_movements where ingredient_id = $1 and ($2::uuid is null or outlet_id = $2::uuid)`,
    [ing, outlet ?? null],
  )).n);

/** A cash sale of `qty` of a unit variant at RM5.00 (a multiple of 5 sen), by device `dev`. */
function sale(id: string, variant: string, qty: number, dev = 'T1'): Json {
  const a = saleAction(id, { subtotal_sen: 500 * qty, total_before_rounding_sen: 500 * qty, total_sen: 500 * qty, tendered_sen: 500 * qty, change_sen: 0, shift_id: dev === 'T1' ? 'sh1' : 'sh2' });
  a.lines = [line(id, 0, { variant_id: variant, qty, unit_price_sen: 500, gross_sen: 500 * qty, net_sen: 500 * qty, unit_cost_sen: 200 })];
  a.movements = [movement(`${id}-m0`, { ref_id: id, variant_id: variant, qty: -qty })];
  return forDevice(a, dev);
}
/** A whole weighed line of `grams` at RM18.00/kg (RM = grams x 18 / 1000 rounded; card, so no cash rounding). */
function weighedSale(id: string, variant: string, grams: number): Json {
  const sen = Math.floor((1800 * grams + 500) / 1000);
  const a = saleAction(id, { payment_method: 'card', tendered_sen: null, change_sen: null, subtotal_sen: sen, total_before_rounding_sen: sen, total_sen: sen });
  a.lines = [line(id, 0, { variant_id: variant, qty: 1, weight_g: grams, sold_by: 'kg', rate_sen: 1800, unit_price_sen: sen, gross_sen: sen, net_sen: sen, unit_cost_sen: 100 })];
  a.movements = [movement(`${id}-m0`, { ref_id: id, variant_id: variant, qty: -grams, unit_cost_sen: 500 })];
  return a;
}
/** A refund or void of `qty` of the sale's only line (restocked), approved by the owner. */
function refundOf(id: string, saleId: string, variant: string, qty: number, isVoid: boolean, dev = 'T1'): Json {
  const a = refundAction(id, saleId, [[`${saleId}-l0`, qty]], { is_void: isVoid, total_before_rounding_sen: 500 * qty, total_sen: 500 * qty, shift_id: dev === 'T1' ? 'sh1' : 'sh2' });
  a.refund_lines = [{ device_id: 'T1', sale_line_id: `${saleId}-l0`, qty, net_sen: 500 * qty, sst_sen: 0, cost_sen: 200 * qty, restock: true }];
  a.movements = [movement(`${id}-m0`, { type: 'refund_return', qty, ref_id: id, variant_id: variant })];
  const signed = approve(forDevice(a, dev), 'refund', 'own1', Date.now(), { shopId: DEFAULT_SHOP, deviceId: dev });
  (signed.approval_proof as Json).device_id = dev;
  return signed;
}
function forDevice(a: Json, dev: string): Json {
  if (dev === 'T1') return a;
  const out = JSON.parse(JSON.stringify(a)) as Json;
  const fix = (o: unknown) => {
    if (o && typeof o === 'object' && 'device_id' in (o as Json)) (o as Json).device_id = dev;
  };
  for (const v of Object.values(out)) Array.isArray(v) ? v.forEach(fix) : fix(v);
  const s = out.sale as Json | undefined;
  if (s) s.receipt_no = String(s.receipt_no).replace(/^T1/, dev);
  return out;
}
const bakedIn = (id: string, variant: string, qty: number, dev = 'T1'): Json =>
  stockAction([movement(id, { type: 'baked_in', qty, variant_id: variant, device_id: dev, unit_cost_sen: 200 })]);

beforeEach(async () => {
  resetReceipts();
  db = server();
  ({ owner, t1, t2 } = await fx.seedPushServer(db));
  A = (await rows<{ id: string }>(`select id from outlets where shop_id = $1 and is_default`, [DEFAULT_SHOP]))[0]!.id;
  await db.exec(`
    insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen) values ('vbun', 'BUN-1', 'i1', 'c1', 'Bun', 500, 200), ('vbun2', 'BUN-2', 'i1', 'c1', 'Bun two', 500, 200);
    insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, sold_by) values ('vscoop', 'SCOOP', 'i1', 'c1', 'Ice cream (kg)', 1800, 500, 'kg');`);
  flour = await saveIng('Flour', 'g', { code: 'FLR', purchase_unit_name: '25 kg bag', purchase_unit_size: 25000, cost_per_purchase_unit_sen: 8500, low_stock_threshold: 5000 });
  sugar = await saveIng('Sugar', 'g', { purchase_unit_name: '1 kg bag', purchase_unit_size: 1000, cost_per_purchase_unit_sen: 450 });
  milk = await saveIng('Milk', 'ml', { purchase_unit_name: '1 L carton', purchase_unit_size: 1000, cost_per_purchase_unit_sen: 600 });
  await push(t1, 'sync_push_shift', fx.shiftAction(shift()));
});

describe('ingredients', () => {
  it('saves, edits and audits an ingredient; names and codes are unique per shop', async () => {
    expect(await rows(`select name, code, base_unit, purchase_unit_size, cost_per_purchase_unit_sen from ingredients where id = $1`, [flour])).toEqual([
      { name: 'Flour', code: 'FLR', base_unit: 'g', purchase_unit_size: 25000, cost_per_purchase_unit_sen: 8500 },
    ]);
    await call(owner, 'bo_ingredient_save', { id: flour, name: 'Plain flour', cost_per_purchase_unit_sen: 9000 });
    expect(await rows(`select name, base_unit, cost_per_purchase_unit_sen, code from ingredients where id = $1`, [flour])).toEqual([
      { name: 'Plain flour', base_unit: 'g', cost_per_purchase_unit_sen: 9000, code: 'FLR' },
    ]);
    expect((await rows(`select action from audit_log where action like 'ingredient.%' order by at`)).length).toBeGreaterThanOrEqual(2);
    expect(await fail(owner, 'bo_ingredient_save', { name: 'plain FLOUR', base_unit: 'g' })).toMatch(/already exists/);
    expect(await fail(owner, 'bo_ingredient_save', { name: 'Other', code: 'flr', base_unit: 'g' })).toMatch(/already exists/);
    expect(await fail(owner, 'bo_ingredient_save', { name: 'Bad', base_unit: 'kg' })).toMatch(/unit must be/);
    expect(await fail(owner, 'bo_ingredient_save', { name: 'Bad', base_unit: 'g', purchase_unit_size: 0 })).toMatch(/bad payload/);
    expect(await fail(owner, 'bo_ingredient_save', { name: 'Bad', base_unit: 'g', purchase_unit_size: 1.5 })).toMatch(/bad payload/);
  });

  it('keeps cost as a purchase-unit figure: no per-gram rounding (RM 0.45 a kg of sugar is not 0 sen a gram)', async () => {
    // 3 g of sugar per bun is 3 x 450 / 1000 = 1.35 sen; a recipe of 10 buns with 3 g costs round(1.35 / 10 ...) in one step.
    await saveRecipe('vbun', 1, 'when_sold', [[sugar, 3]]);
    expect(await one(`select app.recipe_unit_cost_sen($1, 'vbun') as c`, [DEFAULT_SHOP])).toEqual({ c: 1 });
    await saveRecipe('vbun', 1, 'when_sold', [[sugar, 300]]);
    expect(await one(`select app.recipe_unit_cost_sen($1, 'vbun') as c`, [DEFAULT_SHOP])).toEqual({ c: 135 });
    // 100 buns of 300 g: 135 sen x 100 exactly = 13500 / 100, never 1 sen per gram x anything.
    await saveRecipe('vbun', 7, 'when_sold', [[sugar, 3], [flour, 400]]);
    // (3 x 450 / 1000 + 400 x 8500 / 25000) / 7 = (1.35 + 136) / 7 = 19.62 -> 20
    expect(await one(`select app.recipe_unit_cost_sen($1, 'vbun') as c`, [DEFAULT_SHOP])).toEqual({ c: 20 });
  });

  it('changes the base unit only while nothing uses the ingredient, and deletes only an unused one', async () => {
    const x = await saveIng('Cocoa', 'g');
    await call(owner, 'bo_ingredient_save', { id: x, name: 'Cocoa', base_unit: 'ml' });
    await call(owner, 'bo_ingredient_move', { request_id: 'r1', ingredient_id: x, outlet_id: A, kind: 'stock_in', qty: 500 });
    expect(await fail(owner, 'bo_ingredient_save', { id: x, name: 'Cocoa', base_unit: 'g' })).toMatch(/unit cannot change/);
    await expect(as(db, owner, (tx) => tx.query(`select bo_ingredient_delete($1)`, [x]))).rejects.toThrow(/switch it off instead/);
    const y = await saveIng('Salt', 'g');
    await as(db, owner, (tx) => tx.query(`select bo_ingredient_delete($1)`, [y]));
    expect(await rows(`select 1 from ingredients where id = $1`, [y])).toHaveLength(0);
    // Switched off: kept, and can no longer be stocked in or added to a recipe.
    await call(owner, 'bo_ingredient_save', { id: x, name: 'Cocoa', active: false });
    expect(await fail(owner, 'bo_ingredient_move', { request_id: 'r2', ingredient_id: x, outlet_id: A, kind: 'stock_in', qty: 5 })).toMatch(/switched off/);
    expect(await fail(owner, 'bo_recipe_save', { variant_id: 'vbun', yield_qty: 1, use_mode: 'when_sold', lines: [{ ingredient_id: x, qty: 1 }] })).toMatch(/switched off/);
  });
});

describe('manual stock', () => {
  it('stock-in (base units or purchase units), disposal and adjustment write the ledger, are audited and sum to the stock', async () => {
    await call(owner, 'bo_ingredient_move', { request_id: 'a', ingredient_id: flour, outlet_id: A, kind: 'stock_in', purchase_qty: 2 });
    expect(await stock(flour)).toBe(50000);
    expect(await rows(`select purchase_qty, purchase_unit_cost_sen, pack_size from ingredient_movements where ingredient_id = $1`, [flour])).toEqual([
      { purchase_qty: 2, purchase_unit_cost_sen: 8500, pack_size: 25000 },
    ]);
    await call(owner, 'bo_ingredient_move', { request_id: 'b', ingredient_id: flour, outlet_id: A, kind: 'disposal', qty: 1200, reason: 'spilt' });
    const adj = await call<{ onHand: number }>(owner, 'bo_ingredient_move', { request_id: 'c', ingredient_id: flour, outlet_id: A, kind: 'adjustment', qty: -300, reason: 'count', expected_on_hand: 48800 });
    expect(adj.onHand).toBe(48500);
    expect(await stock(flour)).toBe(48500);
    expect((await rows<{ n: string }>(`select 1 as n from ingredient_levels_by_outlet where ingredient_id = $1 and on_hand = 48500 and outlet_id = $2`, [flour, A]))).toHaveLength(1);
    const audit = await rows<{ action: string }>(`select action from audit_log where action like 'ingredient.%' and action <> 'ingredient.create' order by at`);
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['ingredient.stock_in', 'ingredient.disposal', 'ingredient.adjustment']));
  });

  it('refuses a stale count, a missing reason, a zero or fractional quantity, and both quantity forms together', async () => {
    const m = { ingredient_id: flour, outlet_id: A };
    expect(await fail(owner, 'bo_ingredient_move', { ...m, request_id: 'a', kind: 'adjustment', qty: 5 })).toMatch(/reason required/);
    expect(await fail(owner, 'bo_ingredient_move', { ...m, request_id: 'a', kind: 'disposal', qty: 5 })).toMatch(/reason required/);
    expect(await fail(owner, 'bo_ingredient_move', { ...m, request_id: 'a', kind: 'adjustment', qty: 0, reason: 'x' })).toMatch(/bad quantity/);
    expect(await fail(owner, 'bo_ingredient_move', { ...m, request_id: 'a', kind: 'adjustment', qty: 2.5, reason: 'x' })).toMatch(/bad payload/);
    expect(await fail(owner, 'bo_ingredient_move', { ...m, request_id: 'a', kind: 'stock_in', qty: 5, purchase_qty: 1 })).toMatch(/not both/);
    expect(await fail(owner, 'bo_ingredient_move', { ...m, request_id: 'a', kind: 'adjustment', qty: 5, reason: 'x', expected_on_hand: 99 })).toMatch(/stock changed/);
    expect(await fail(owner, 'bo_ingredient_move', { ...m, request_id: 'a', kind: 'move' })).toMatch(/bad payload/);
    expect(await stock(flour)).toBe(0);
  });

  it('is safe to retry: the same request id changes nothing', async () => {
    const p = { request_id: 'same', ingredient_id: flour, outlet_id: A, kind: 'stock_in', qty: 700 };
    expect((await call<{ status: string }>(owner, 'bo_ingredient_move', p)).status).toBe('ok');
    expect((await call<{ status: string; onHand: number }>(owner, 'bo_ingredient_move', p))).toMatchObject({ status: 'duplicate', onHand: 700 });
    expect(await stock(flour)).toBe(700);
    expect(await fail(owner, 'bo_ingredient_move', { ...p, ingredient_id: sugar })).toMatch(/request id reused/);
  });

  it('refuses the same request id with other contents, and still answers an identical retry after things changed', async () => {
    const p = { request_id: 'same2', ingredient_id: flour, outlet_id: A, kind: 'stock_in', purchase_qty: 1, expected_on_hand: 0 };
    await call(owner, 'bo_ingredient_move', p);
    await db.query(`update ingredients set cost_per_purchase_unit_sen = 9999, active = false where id = $1`, [flour]);
    expect(await call(owner, 'bo_ingredient_move', p)).toMatchObject({ status: 'duplicate', onHand: 25000 });
    expect(await fail(owner, 'bo_ingredient_move', { ...p, purchase_qty: 2 })).toMatch(/request id reused/);
    expect(await fail(owner, 'bo_ingredient_move', { request_id: 'same2', ingredient_id: flour, outlet_id: A, kind: 'disposal', qty: 9, reason: 'x' })).toMatch(/request id reused/);
    expect(await stock(flour)).toBe(25000);
  });

  it('the ledger is never edited or deleted', async () => {
    await call(owner, 'bo_ingredient_move', { request_id: 'a', ingredient_id: flour, outlet_id: A, kind: 'stock_in', qty: 700 });
    await expect(db.query(`update ingredient_movements set qty = 1`)).rejects.toThrow(/never changed or deleted/);
    await expect(db.query(`delete from ingredient_movements`)).rejects.toThrow(/never changed or deleted/);
  });
});

describe('recipes', () => {
  it('a recipe belongs to one variant and says when it uses ingredients; made-to-order shows on the variant', async () => {
    const r = await saveRecipe('vbun', 10, 'when_sold', [[flour, 400], [sugar, 30]]);
    expect(r.version).toBe(1);
    expect(await one(`select made_to_order from variants where id = 'vbun'`)).toEqual({ made_to_order: true });
    // One recipe per variant (a variant never does both modes): saving again replaces it and changes the mode.
    const r2 = await saveRecipe('vbun', 10, 'when_baked', [[flour, 400], [sugar, 30]]);
    expect(r2.id).toBe(r.id);
    expect(r2.version).toBe(2);
    expect(await one(`select made_to_order from variants where id = 'vbun'`)).toEqual({ made_to_order: false });
    expect(await rows(`select 1 from recipes where variant_id = 'vbun'`)).toHaveLength(1);
    await expect(db.query(`insert into recipes (variant_id, yield_qty, use_mode) values ('vbun', 1, 'when_sold')`)).rejects.toThrow();
    // Saving the same thing again changes nothing (no new version).
    expect((await saveRecipe('vbun', 10, 'when_baked', [[sugar, 30], [flour, 400]])).unchanged).toBe(true);
    expect(await one(`select version from recipes where variant_id = 'vbun'`)).toEqual({ version: 2 });
  });

  it('audits create, update and delete, and a delete clears the made-to-order flag', async () => {
    await saveRecipe('vbun', 10, 'when_sold', [[flour, 400]]);
    await saveRecipe('vbun', 12, 'when_sold', [[flour, 500]]);
    await as(db, owner, (tx) => tx.query(`select bo_recipe_delete('vbun')`));
    const a = await rows<{ action: string; before: Json | null; after: Json | null }>(`select action, before, after from audit_log where entity = 'recipe' order by at`);
    expect(a.map((x) => x.action)).toEqual(['recipe.create', 'recipe.update', 'recipe.delete']);
    expect(a[1]!.before).toMatchObject({ yield: 10, mode: 'when_sold' });
    expect(a[1]!.after).toMatchObject({ yield: 12, lines: [{ ingredient: 'Flour', qty: 500 }] });
    expect(await one(`select made_to_order from variants where id = 'vbun'`)).toEqual({ made_to_order: false });
    expect(await rows(`select 1 from recipe_lines`)).toHaveLength(0);
  });

  it('refuses bad recipes: no lines, repeated or unknown ingredient, fractions, zero, unknown item, a stale version', async () => {
    const base = { variant_id: 'vbun', yield_qty: 10, use_mode: 'when_sold' };
    expect(await fail(owner, 'bo_recipe_save', { ...base, lines: [] })).toMatch(/at least one ingredient/);
    expect(await fail(owner, 'bo_recipe_save', { ...base, lines: [{ ingredient_id: flour, qty: 1 }, { ingredient_id: flour, qty: 2 }] })).toMatch(/twice/);
    expect(await fail(owner, 'bo_recipe_save', { ...base, lines: [{ ingredient_id: randomUUID(), qty: 1 }] })).toMatch(/unknown ingredient/);
    expect(await fail(owner, 'bo_recipe_save', { ...base, lines: [{ ingredient_id: flour, qty: 0.5 }] })).toMatch(/bad payload/);
    expect(await fail(owner, 'bo_recipe_save', { ...base, lines: [{ ingredient_id: flour, qty: 0 }] })).toMatch(/bad payload/);
    expect(await fail(owner, 'bo_recipe_save', { ...base, yield_qty: 0, lines: [{ ingredient_id: flour, qty: 1 }] })).toMatch(/bad payload/);
    expect(await fail(owner, 'bo_recipe_save', { ...base, use_mode: 'sometimes', lines: [{ ingredient_id: flour, qty: 1 }] })).toMatch(/when the ingredients are used/);
    expect(await fail(owner, 'bo_recipe_save', { ...base, variant_id: 'nope', lines: [{ ingredient_id: flour, qty: 1 }] })).toMatch(/unknown item/);
    await saveRecipe('vbun', 10, 'when_sold', [[flour, 400]]);
    expect(await fail(owner, 'bo_recipe_save', { ...base, base_version: 7, lines: [{ ingredient_id: flour, qty: 1 }] })).toMatch(/changed by someone else/);
  });

  it('sets the item cost from the recipe cost on request (and only then)', async () => {
    await saveRecipe('vbun', 10, 'when_sold', [[flour, 400], [sugar, 30]]);
    // (400 x 8500 / 25000 + 30 x 450 / 1000) / 10 = (136 + 13.5) / 10 = 14.95 -> 15
    expect(await one(`select cost_sen from variants where id = 'vbun'`)).toEqual({ cost_sen: 200 });
    const res = await as(db, owner, async (tx) => (await tx.query<{ r: Json }>(`select bo_recipe_apply_cost('vbun') as r`)).rows[0]!.r);
    expect(res).toEqual({ costSen: 15, previousCostSen: 200 });
    expect(await one(`select cost_sen from variants where id = 'vbun'`)).toEqual({ cost_sen: 15 });
    expect(await rows(`select action from audit_log where action = 'catalog.price_change'`)).toHaveLength(1);
    await expect(as(db, owner, (tx) => tx.query(`select bo_recipe_apply_cost('v1')`))).rejects.toThrow(/no recipe/);
  });

  it('a weighed variant: the yield is grams and the cost is per kg', async () => {
    // 1000 g of ice cream takes 800 ml milk and 200 g sugar: (800 x 600 / 1000 + 200 x 450 / 1000) / 1000 g x 1000 g per kg = 480 + 90 = 570 sen per kg.
    await saveRecipe('vscoop', 1000, 'when_sold', [[milk, 800], [sugar, 200]]);
    const res = await as(db, owner, async (tx) => (await tx.query<{ r: Json }>(`select bo_recipe_apply_cost('vscoop') as r`)).rows[0]!.r);
    expect(res).toEqual({ costSen: 570, previousCostSen: 500 });
  });
});

describe('when sold (made to order)', () => {
  beforeEach(async () => {
    await saveRecipe('vbun', 10, 'when_sold', [[flour, 400], [sugar, 30]]); // 40 g flour and 3 g sugar per bun
    await call(owner, 'bo_ingredient_move', { request_id: 'in1', ingredient_id: flour, outlet_id: A, kind: 'stock_in', qty: 10000 });
  });

  it('takes the ingredients when the sale reaches the server, at the sale outlet, in the same transaction', async () => {
    expect((await push(t1, 'sync_push_sale', sale('s1', 'vbun', 3))).status).toBe('ok');
    expect(await stock(flour)).toBe(10000 - 120);
    expect(await stock(sugar)).toBe(-9);
    expect(await rows(`select type, qty, variant_id, ref, source_ref, outlet_id from ingredient_movements where ingredient_id = $1 and type = 'sale_use'`, [flour])).toEqual([
      { type: 'sale_use', qty: -120, variant_id: 'vbun', ref: 's1', source_ref: 'sm:s1-m0', outlet_id: A },
    ]);
  });

  it('lets stock go negative, never refuses the sale, and the ingredient alerts show it', async () => {
    expect((await push(t1, 'sync_push_sale', sale('s1', 'vbun', 300))).status).toBe('ok');
    expect(await stock(sugar)).toBe(-900);
    const neg = await rows<{ name: string; on_hand: number }>(`select name, on_hand from ingredient_levels_by_outlet where on_hand < 0 and outlet_id = $1`, [A]);
    // 300 buns x 40 g of flour is more than the 10,000 g in stock: it goes negative too, and the sale was not refused.
    expect(neg).toEqual([{ name: 'Flour', on_hand: -2000 }, { name: 'Sugar', on_hand: -900 }]);
    expect(await rows(`select name from ingredient_levels_by_outlet where low and outlet_id = $1 order by name`, [A])).toEqual([{ name: 'Flour' }, { name: 'Milk' }, { name: 'Sugar' }]);
  });

  it('is safe to retry: the same sale pushed again deducts nothing more', async () => {
    const a = sale('s1', 'vbun', 3);
    await push(t1, 'sync_push_sale', a);
    expect((await push(t1, 'sync_push_sale', a)).status).toBe('duplicate');
    expect(await stock(flour)).toBe(10000 - 120);
    // The same cause can never be written twice, whatever replays (the key is unique per ingredient).
    await expect(db.query(
      `insert into ingredient_movements (shop_id, outlet_id, ingredient_id, type, qty, source_ref) values ($1, $2, $3, 'sale_use', -5, 'sm:s1-m0')`,
      [DEFAULT_SHOP, A, flour],
    )).rejects.toThrow(/duplicate key/);
  });

  it('a void returns the ingredients; a refund does not (the food was made)', async () => {
    await push(t1, 'sync_push_sale', sale('s1', 'vbun', 4));
    await push(t1, 'sync_push_sale', sale('s2', 'vbun', 4));
    expect(await stock(flour)).toBe(10000 - 320);
    expect((await push(t1, 'sync_push_refund', refundOf('r1', 's1', 'vbun', 2, false))).status).toBe('ok');
    expect(await stock(flour)).toBe(10000 - 320);
    expect(await rows(`select 1 from ingredient_movements where type = 'void_return'`)).toHaveLength(0);
    expect((await push(t1, 'sync_push_refund', refundOf('r2', 's2', 'vbun', 4, true))).status).toBe('ok');
    expect(await stock(flour)).toBe(10000 - 160);
    expect(await rows(`select type, qty, ref from ingredient_movements where type = 'void_return' and ingredient_id = $1`, [flour])).toEqual([{ type: 'void_return', qty: 160, ref: 'r2' }]);
    // A void's retry returns nothing more.
    await push(t1, 'sync_push_refund', refundOf('r2', 's2', 'vbun', 4, true)).catch(() => undefined);
    expect(await stock(flour)).toBe(10000 - 160);
    // The finished-goods stock still follows its own rules (the refund and the void put the buns back).
    expect(Number((await one<{ n: string }>(`select sum(qty) as n from stock_movements where variant_id = 'vbun'`)).n)).toBe(-8 + 2 + 4);
  });

  it('a void straight after a sale puts back exactly what it took, fractions included', async () => {
    await push(t1, 'sync_push_sale', sale('s1', 'vbun', 7)); // 280 g flour, 21 g sugar
    await push(t1, 'sync_push_refund', refundOf('r1', 's1', 'vbun', 7, true));
    expect(await stock(flour)).toBe(10000);
    expect(await stock(sugar)).toBe(0);
  });

  it('a void after the recipe was edited, switched to when baked or removed returns exactly what the sale took', async () => {
    await push(t1, 'sync_push_sale', sale('s1', 'vbun', 7)); // 280 g flour, 21 g sugar
    const flourAfterSale = await stock(flour);
    const sugarAfterSale = await stock(sugar);
    expect(flourAfterSale).toBe(10000 - 280);
    await saveRecipe('vbun', 1, 'when_sold', [[flour, 100], [sugar, 7]]); // edited
    await push(t1, 'sync_push_refund', refundOf('r1', 's1', 'vbun', 7, true));
    expect(await stock(flour)).toBe(10000);
    expect(await stock(sugar)).toBe(0);
    expect(sugarAfterSale).toBe(-21);

    await push(t1, 'sync_push_sale', sale('s2', 'vbun', 7)); // now 700 g flour
    await saveRecipe('vbun', 1, 'when_baked', [[flour, 100]]);
    await push(t1, 'sync_push_refund', refundOf('r2', 's2', 'vbun', 7, true));
    expect(await stock(flour)).toBe(10000);

    await saveRecipe('vbun', 1, 'when_sold', [[flour, 50]]);
    await push(t1, 'sync_push_sale', sale('s3', 'vbun', 3));
    expect(await stock(flour)).toBe(10000 - 150);
    await as(db, owner, (tx) => tx.query(`select bo_recipe_delete('vbun')`));
    await push(t1, 'sync_push_refund', refundOf('r3', 's3', 'vbun', 3, true));
    expect(await stock(flour)).toBe(10000);
  });

  it('two sales share a remainder, one is voided, and a repeated void changes nothing', async () => {
    await saveRecipe('vbun', 10, 'when_sold', [[sugar, 7]]);
    await push(t1, 'sync_push_sale', sale('a', 'vbun', 1)); // 0.7 -> 0, carry 7
    await push(t1, 'sync_push_sale', sale('b', 'vbun', 1)); // 1.4 -> 1, carry 4
    expect(await stock(sugar)).toBe(-1);
    await push(t1, 'sync_push_refund', refundOf('ra', 'a', 'vbun', 1, true));
    // Only b is left: 0.7 g, so nothing at all should have been taken.
    expect(await stock(sugar)).toBe(0);
    expect(Number((await one<{ c: string }>(`select carry as c from ingredient_use_carry where ingredient_id = $1`, [sugar])).c)).toBe(7);
    await push(t1, 'sync_push_refund', refundOf('ra', 'a', 'vbun', 1, true)).catch(() => undefined);
    expect(await stock(sugar)).toBe(0);
    expect(Number((await one<{ c: string }>(`select carry as c from ingredient_use_carry where ingredient_id = $1`, [sugar])).c)).toBe(7);
  });

  it('a made-to-order item is left out of finished-goods stock alerts: dashboard flag and the daily report', async () => {
    await push(t1, 'sync_push_sale', sale('s1', 'vbun', 5));
    expect(Number((await one<{ n: string }>(`select on_hand as n from stock_levels where variant_id = 'vbun'`)).n)).toBe(-5);
    const snap = await one<{ s: Json }>(`select report_snapshot($1, (now() at time zone 'Asia/Kuala_Lumpur')::date) as s`, [DEFAULT_SHOP]);
    const stockAlerts = (snap.s as { stock?: { negative: Array<{ item: string }>; low: Array<{ item: string }> } }).stock;
    const items = [...(stockAlerts?.negative ?? []), ...(stockAlerts?.low ?? [])].map((x) => x.item);
    expect(items).toContain('Loaf - Bun two');
    expect(items).not.toContain('Loaf - Bun');
  });

  it('a made-to-order item does not deduct when finished goods are baked in (one mode only)', async () => {
    await push(t1, 'sync_push_stock', bakedIn('b1', 'vbun', 10));
    expect(await stock(flour)).toBe(10000);
  });

  it('a pre-order uses the ingredients when it is COLLECTED, not when it is paid', async () => {
    const paid = saleAction('ps1', { source: 'preorder', preorder_id: 'po1' });
    paid.lines = [line('ps1', 0, { variant_id: 'vbun', qty: 2, unit_price_sen: 500, gross_sen: 1000, net_sen: 1000 })];
    Object.assign(paid.sale as Json, { subtotal_sen: 1000, total_before_rounding_sen: 1000, total_sen: 1000, tendered_sen: 1000, change_sen: 0 });
    paid.movements = [];
    await push(t1, 'sync_push_sale', paid);
    await push(t1, 'sync_push_preorder', preorderAction(preorder({ lines: [{ variant_id: 'vbun', qty: 2, item_name: 'Loaf', variant_name: 'Bun' }] })));
    expect(await stock(flour)).toBe(10000);
    const collected = preorderAction(preorder({ status: 'collected', version: 2, lines: [{ variant_id: 'vbun', qty: 2, item_name: 'Loaf', variant_name: 'Bun' }] }),
      [movement('pc1', { type: 'preorder_collect', qty: -2, ref_id: 'po1', variant_id: 'vbun' })]);
    await push(t1, 'sync_push_preorder', collected);
    expect(await stock(flour)).toBe(10000 - 80);
    expect((await push(t1, 'sync_push_preorder', collected)).status).toBe('duplicate');
    expect(await stock(flour)).toBe(10000 - 80);
    // Voiding the paid pre-order's sale returns what the collection took.
    await push(t1, 'sync_push_refund', approve(Object.assign(refundOf('r1', 'ps1', 'vbun', 2, true), {}), 'refund', 'own1'));
    expect(await stock(flour)).toBe(10000);
  });

  it('a void of a pre-order sale that was never collected returns nothing', async () => {
    const paid = saleAction('ps1', { source: 'preorder', preorder_id: 'po1' });
    paid.lines = [line('ps1', 0, { variant_id: 'vbun', qty: 2, unit_price_sen: 500, gross_sen: 1000, net_sen: 1000 })];
    Object.assign(paid.sale as Json, { subtotal_sen: 1000, total_before_rounding_sen: 1000, total_sen: 1000, tendered_sen: 1000, change_sen: 0 });
    paid.movements = [];
    await push(t1, 'sync_push_sale', paid);
    const v = refundOf('r1', 'ps1', 'vbun', 2, true);
    v.movements = [];
    await push(t1, 'sync_push_refund', approve(v, 'refund', 'own1'));
    expect(await stock(flour)).toBe(10000);
    expect(await rows(`select 1 from ingredient_movements where type = 'void_return'`)).toHaveLength(0);
  });
});

describe('when baked', () => {
  beforeEach(async () => {
    await saveRecipe('vbun', 10, 'when_baked', [[flour, 400], [sugar, 30]]);
    await call(owner, 'bo_ingredient_move', { request_id: 'in1', ingredient_id: flour, outlet_id: A, kind: 'stock_in', qty: 10000 });
  });

  it('deducts a batch share when finished goods are added by baked_in, and nothing when they are sold', async () => {
    expect((await push(t1, 'sync_push_stock', bakedIn('b1', 'vbun', 20))).status).toBe('ok');
    expect(await stock(flour)).toBe(10000 - 800);
    expect(await stock(sugar)).toBe(-60);
    expect(await rows(`select type, ref from ingredient_movements where ingredient_id = $1 and type = 'bake_use'`, [flour])).toEqual([{ type: 'bake_use', ref: null }]);
    await push(t1, 'sync_push_sale', sale('s1', 'vbun', 5));
    expect(await stock(flour)).toBe(10000 - 800);
    expect(await one(`select made_to_order from variants where id = 'vbun'`)).toEqual({ made_to_order: false });
  });

  it('a retry of the same stock-in does not deduct twice', async () => {
    const a = bakedIn('b1', 'vbun', 20);
    await push(t1, 'sync_push_stock', a);
    expect((await push(t1, 'sync_push_stock', a)).status).toBe('duplicate');
    expect(await stock(flour)).toBe(10000 - 800);
  });

  it('a void or refund of a sale does not return ingredients (they were used when baked)', async () => {
    await push(t1, 'sync_push_stock', bakedIn('b1', 'vbun', 20));
    await push(t1, 'sync_push_sale', sale('s1', 'vbun', 4));
    await push(t1, 'sync_push_refund', refundOf('r1', 's1', 'vbun', 4, true));
    expect(await stock(flour)).toBe(10000 - 800);
    expect(await rows(`select 1 from ingredient_movements where type = 'void_return'`)).toHaveLength(0);
  });

  it('other stock movements (disposal, adjustment, supplier stock-in) of the item use no ingredients', async () => {
    await push(t1, 'sync_push_stock', stockAction([movement('d1', { type: 'supplier_in', qty: 5, variant_id: 'vbun' })]));
    await push(t1, 'sync_push_stock', stockAction([movement('d2', { type: 'disposal', qty: -1, variant_id: 'vbun' })]));
    expect(await stock(flour)).toBe(10000);
  });
});

describe('rounding', () => {
  it('100 sales of 1 take exactly what 1 sale of 100 takes, and any split lands on the same total', async () => {
    // 0.3 g of sugar, 40.8 g of flour per piece: neither is a whole number of grams.
    await saveRecipe('vbun', 10, 'when_sold', [[sugar, 3], [flour, 408]]);
    await saveRecipe('vbun2', 10, 'when_sold', [[sugar, 3], [flour, 408]]);
    for (let i = 0; i < 100; i++) await push(t1, 'sync_push_sale', sale(`a${i}`, 'vbun', 1));
    await push(t1, 'sync_push_sale', sale('big', 'vbun2', 100));
    const by = async (v: string, ing: string) => Number((await one<{ n: string }>(`select coalesce(sum(qty), 0) as n from ingredient_movements where variant_id = $1 and ingredient_id = $2`, [v, ing])).n);
    expect(await by('vbun', sugar)).toBe(-30);
    expect(await by('vbun2', sugar)).toBe(-30);
    expect(await by('vbun', flour)).toBe(-4080);
    expect(await by('vbun2', flour)).toBe(-4080);
  });

  it('uneven splits (7, 13, 80) match 100 at once, and no moment is more than one unit from the exact figure', async () => {
    await saveRecipe('vbun', 10, 'when_sold', [[sugar, 3]]);
    await saveRecipe('vbun2', 10, 'when_sold', [[sugar, 3]]);
    let sold = 0;
    for (const [i, q] of [7, 13, 80].entries()) {
      await push(t1, 'sync_push_sale', sale(`u${i}`, 'vbun', q));
      sold += q;
      const used = -Number((await one<{ n: string }>(`select coalesce(sum(qty), 0) as n from ingredient_movements where variant_id = 'vbun' and ingredient_id = $1`, [sugar])).n);
      expect(Math.abs(used - (sold * 3) / 10)).toBeLessThan(1);
      expect(used).toBe(Math.floor((sold * 3) / 10));
    }
    await push(t1, 'sync_push_sale', sale('one', 'vbun2', 100));
    expect(await stock(sugar)).toBe(-60);
  });

  it('the remainder survives a void, and a recipe edit starts a fresh remainder', async () => {
    await saveRecipe('vbun', 10, 'when_sold', [[sugar, 3]]);
    await push(t1, 'sync_push_sale', sale('s1', 'vbun', 4)); // 1.2 -> 1
    expect(await stock(sugar)).toBe(-1);
    await push(t1, 'sync_push_sale', sale('s2', 'vbun', 4)); // 2.4 -> 2
    expect(await stock(sugar)).toBe(-2);
    await push(t1, 'sync_push_refund', refundOf('r2', 's2', 'vbun', 4, true));
    expect(await stock(sugar)).toBe(-1);
    expect(Number((await one<{ c: string }>(`select carry as c from ingredient_use_carry where ingredient_id = $1`, [sugar])).c)).toBe(2);
    await saveRecipe('vbun', 10, 'when_sold', [[sugar, 3]], { note: 'same figures, new note' });
    await saveRecipe('vbun', 20, 'when_sold', [[sugar, 3]]);
    await push(t1, 'sync_push_sale', sale('s3', 'vbun', 20)); // 3 g exactly, fresh remainder
    expect(await stock(sugar)).toBe(-4);
  });
});

describe('weighed variants', () => {
  it('a recipe in grams takes ingredients for the grams sold, once per sale, with remainders carried', async () => {
    // 1000 g of ice cream: 800 ml milk, 200 g sugar. 333 g sold twice: 266.4 ml then 532.8 ml in total.
    await saveRecipe('vscoop', 1000, 'when_sold', [[milk, 800], [sugar, 200]]);
    await fx.push(db, t1, 'sync_push_shift', fx.shiftAction(shift('shW'))).catch(() => undefined);
    await push(t1, 'sync_push_sale', weighedSale('w1', 'vscoop', 333));
    expect(await stock(milk)).toBe(-266);
    expect(await stock(sugar)).toBe(-66);
    await push(t1, 'sync_push_sale', weighedSale('w2', 'vscoop', 333));
    expect(await stock(milk)).toBe(-532);
    expect(await stock(sugar)).toBe(-133);
  });

  it('a void of a weighed sale returns the grams it took', async () => {
    await saveRecipe('vscoop', 1000, 'when_sold', [[milk, 800]]);
    await push(t1, 'sync_push_sale', weighedSale('w1', 'vscoop', 350));
    expect(await stock(milk)).toBe(-280);
    const sen = Math.floor((1800 * 350 + 500) / 1000);
    const a = refundAction('wr1', 'w1', [['w1-l0', 1]], { is_void: true, method: 'card', total_before_rounding_sen: sen, total_sen: sen });
    a.refund_lines = [{ device_id: 'T1', sale_line_id: 'w1-l0', qty: 1, net_sen: sen, sst_sen: 0, cost_sen: 100, restock: true }];
    a.movements = [movement('wr1-m0', { type: 'refund_return', qty: 350, ref_id: 'wr1', variant_id: 'vscoop' })];
    expect((await push(t1, 'sync_push_refund', approve(a, 'refund', 'own1'))).status).toBe('ok');
    expect(await stock(milk)).toBe(0);
  });

  it('a weighed baked recipe counts grams baked in', async () => {
    await saveRecipe('vscoop', 1000, 'when_baked', [[milk, 800]]);
    await push(t1, 'sync_push_stock', bakedIn('b1', 'vscoop', 2500));
    expect(await stock(milk)).toBe(-2000);
  });
});

describe('outlets', () => {
  beforeEach(async () => {
    B = ((await call<{ id: string }>(owner, 'bo_save_outlet', { name: 'Mall branch', code: 'MALL' }))).id;
    await as(db, owner, (tx) => tx.query(`select bo_move_device('T2', $1::uuid)`, [B]));
    await db.query(`update device_outlet_assignments set from_at = '2026-01-01T00:00:00Z', acked_at = now() where device_id = 'T2' and outlet_id = $1`, [B]);
    await push(t2, 'sync_push_shift', fx.shiftAction(shift('sh2', { device_id: 'T2' })));
    await saveRecipe('vbun', 10, 'when_sold', [[flour, 400]]);
  });

  it('ingredients come off the stock of the outlet that sold, a void returns them there, and the other outlet is untouched', async () => {
    await call(owner, 'bo_ingredient_move', { request_id: 'a', ingredient_id: flour, outlet_id: A, kind: 'stock_in', qty: 5000 });
    await call(owner, 'bo_ingredient_move', { request_id: 'b', ingredient_id: flour, outlet_id: B, kind: 'stock_in', qty: 3000 });
    await push(t1, 'sync_push_sale', sale('s1', 'vbun', 5));
    await push(t2, 'sync_push_sale', sale('s2', 'vbun', 10, 'T2'));
    expect(await stock(flour, A)).toBe(5000 - 200);
    expect(await stock(flour, B)).toBe(3000 - 400);
    expect((await push(t2, 'sync_push_refund', refundOf('r2', 's2', 'vbun', 10, true, 'T2'))).status).toBe('ok');
    expect(await stock(flour, B)).toBe(3000);
    expect(await stock(flour, A)).toBe(5000 - 200);
  });

  it('keeps a separate rounding remainder per outlet, and the tablet cannot choose the outlet', async () => {
    await saveRecipe('vbun', 10, 'when_sold', [[sugar, 3]]);
    const a = sale('s1', 'vbun', 4);
    (a.movements as Json[])[0]!.outlet_id = B;
    await push(t1, 'sync_push_sale', a);
    await push(t2, 'sync_push_sale', sale('s2', 'vbun', 4, 'T2'));
    expect(await stock(sugar, A)).toBe(-1);
    expect(await stock(sugar, B)).toBe(-1);
    expect(await rows(`select outlet_id from ingredient_use_carry order by outlet_id`)).toHaveLength(2);
  });

  it('stock-in, disposal and purchase receipts name an outlet of this shop', async () => {
    expect(await fail(owner, 'bo_ingredient_move', { request_id: 'a', ingredient_id: flour, outlet_id: randomUUID(), kind: 'stock_in', qty: 5 })).toMatch(/unknown outlet/);
    expect(await fail(owner, 'bo_ingredient_move', { request_id: 'a', ingredient_id: flour, kind: 'stock_in', qty: 5 })).toMatch(/outlet required/);
    const other = await addShop(db, 'Other');
    const foreign = (await rows<{ id: string }>(`select id from outlets where shop_id = $1`, [other]))[0]!.id;
    expect(await fail(owner, 'bo_ingredient_move', { request_id: 'a', ingredient_id: flour, outlet_id: foreign, kind: 'stock_in', qty: 5 })).toMatch(/unknown outlet/);
  });
});

describe('usage report', () => {
  it('adds up use, returns, receipts, disposal and adjustments by ingredient, with a cost rounded once, per outlet or for all', async () => {
    B = ((await call<{ id: string }>(owner, 'bo_save_outlet', { name: 'Mall', code: 'MALL' }))).id;
    await saveRecipe('vbun', 10, 'when_sold', [[flour, 400], [sugar, 30]]);
    await call(owner, 'bo_ingredient_move', { request_id: 'a', ingredient_id: flour, outlet_id: A, kind: 'stock_in', purchase_qty: 1 });
    await call(owner, 'bo_ingredient_move', { request_id: 'b', ingredient_id: flour, outlet_id: B, kind: 'stock_in', qty: 1000 });
    await call(owner, 'bo_ingredient_move', { request_id: 'c', ingredient_id: flour, outlet_id: A, kind: 'disposal', qty: 100, reason: 'dropped' });
    await push(t1, 'sync_push_sale', sale('s1', 'vbun', 10));
    await push(t1, 'sync_push_sale', sale('s2', 'vbun', 5));
    await push(t1, 'sync_push_refund', refundOf('r2', 's2', 'vbun', 5, true));
    const day = '2026-11-21'; // the sales' own time (T0)
    // The manual entries were made today, whatever year that is: put them in the report's year.
    await db.exec(`alter table ingredient_movements disable trigger ac_ingredient_movement_immutable;
      update ingredient_movements set created_at = '2026-12-01T04:00:00Z' where request_id is not null;
      alter table ingredient_movements enable trigger ac_ingredient_movement_immutable;`);
    const rep = await as(db, owner, async (tx) => (await tx.query<{ r: { rows: Json[]; totalCostSen: number } }>(`select bo_ingredient_usage($1::date, '2026-12-31'::date, null) as r`, [day])).rows[0]!.r);
    const f = rep.rows.find((r) => r.name === 'Flour')!;
    expect(f).toMatchObject({ used: 600, returned: 200, net_used: 400, received: 26000, disposed: 100, unit: 'g' });
    // 400 g x RM85.00 / 25000 g = 136 sen, rounded once.
    expect(f.cost_sen).toBe(136);
    const at = await as(db, owner, async (tx) => (await tx.query<{ r: { rows: Json[] } }>(`select bo_ingredient_usage($1::date, '2026-12-31'::date, $2) as r`, [day, B])).rows[0]!.r);
    expect(at.rows.find((r) => r.name === 'Flour')).toMatchObject({ used: 0, received: 1000 });
    await expect(as(db, owner, (tx) => tx.query(`select bo_ingredient_usage($1::date, $2::date, null)`, ['2026-01-01', '2026-12-31']))).resolves.toBeDefined();
    await expect(as(db, owner, (tx) => tx.query(`select bo_ingredient_usage($1::date, $2::date, null)`, ['2020-01-01', '2026-12-31']))).rejects.toThrow(/at most a year/);
    await expect(as(db, owner, (tx) => tx.query(`select bo_ingredient_usage($1::date, $1::date, $2)`, [day, randomUUID()]))).rejects.toThrow(/unknown outlet/);
  });
});

describe('tenant isolation', () => {
  it('another shop sees none of it, cannot use its ids, and its sales use only its own recipes', async () => {
    await saveRecipe('vbun', 10, 'when_sold', [[flour, 400]]);
    await call(owner, 'bo_ingredient_move', { request_id: 'a', ingredient_id: flour, outlet_id: A, kind: 'stock_in', qty: 5000 });
    const shop2 = await addShop(db, 'Rival bakery');
    const owner2 = await addUser(db, 'owner', undefined, shop2);
    const out2 = (await rows<{ id: string }>(`select id from outlets where shop_id = $1 and is_default`, [shop2]))[0]!.id;
    for (const t of ['ingredients', 'ingredient_movements', 'recipes', 'recipe_lines', 'ingredient_levels_by_outlet']) {
      expect((await as(db, owner2, (tx) => tx.query(`select 1 from ${t}`))).rows, t).toHaveLength(0);
    }
    // Its own ingredient with the same name is fine; the owner's ids are unknown to it.
    const mine = await saveIng('Flour', 'g', {}, owner2);
    expect(mine).not.toBe(flour);
    expect(await fail(owner2, 'bo_ingredient_save', { id: flour, name: 'Hijack', base_unit: 'g' })).toMatch(/unknown ingredient/);
    expect(await fail(owner2, 'bo_ingredient_move', { request_id: 'x', ingredient_id: flour, outlet_id: out2, kind: 'adjustment', qty: 5, reason: 'x' })).toMatch(/unknown ingredient/);
    expect(await fail(owner2, 'bo_recipe_save', { variant_id: 'vbun', yield_qty: 1, use_mode: 'when_sold', lines: [{ ingredient_id: mine, qty: 1 }] })).toMatch(/unknown item/);
    await expect(as(db, owner2, (tx) => tx.query(`select bo_ingredient_delete($1)`, [flour]))).rejects.toThrow(/unknown ingredient/);
    await expect(as(db, owner2, (tx) => tx.query(`select bo_recipe_apply_cost('vbun')`))).rejects.toThrow(/unknown item/);
    await expect(as(db, owner2, (tx) => tx.query(`select bo_recipe_delete('vbun')`))).rejects.toThrow(/unknown recipe/);
    const rep = await as(db, owner2, async (tx) => (await tx.query<{ r: { rows: Json[] } }>(`select bo_ingredient_usage(current_date - 30, current_date, $1) as r`, [A])).rows[0]!.r).catch((e: Error) => e.message);
    expect(rep).toMatch(/unknown outlet/);
    // Its API role cannot write the tables or read the server-only one.
    await expect(as(db, owner2, (tx) => tx.query(`insert into ingredients (name, base_unit) values ('x', 'g')`))).rejects.toThrow();
    await expect(as(db, owner2, (tx) => tx.query(`select 1 from ingredient_use_carry`))).rejects.toThrow();
    // Tables refuse a row that points into the other shop (composite keys).
    await expect(db.query(`insert into recipe_lines (shop_id, recipe_id, ingredient_id, qty) values ($1, (select id from recipes limit 1), $2, 1)`, [DEFAULT_SHOP, mine])).rejects.toThrow(/foreign key/);
    await expect(db.query(`insert into ingredient_movements (shop_id, outlet_id, ingredient_id, type, qty) values ($1, $2, $3, 'adjustment', 1)`, [DEFAULT_SHOP, out2, flour])).rejects.toThrow(/foreign key/);
    await expect(db.query(`insert into recipes (shop_id, variant_id, yield_qty, use_mode) values ($1, 'vbun', 1, 'when_sold')`, [shop2])).rejects.toThrow(/foreign key/);
    // A sale in shop 1 touches only shop 1's ingredients.
    await push(t1, 'sync_push_sale', sale('s1', 'vbun', 5));
    expect(await rows(`select 1 from ingredient_movements where shop_id = $1`, [shop2])).toHaveLength(0);
    expect(await stock(flour)).toBe(5000 - 200);
  });
});

describe('permissions', () => {
  let limited: string;
  let stocker: string;
  let reporter: string;
  beforeEach(async () => {
    await db.exec(`
      insert into shop_roles (id, shop_id, name, permissions, max_discount_pct) values
        ('nocat', '${DEFAULT_SHOP}', 'No catalog', array['stock', 'reports', 'purchasing'], 0),
        ('stockonly', '${DEFAULT_SHOP}', 'Stock only', array['stock'], 0),
        ('repo', '${DEFAULT_SHOP}', 'Reports only', array['reports'], 0),
        ('catonly', '${DEFAULT_SHOP}', 'Catalog only', array['catalog'], 0);`);
    limited = await addUser(db, 'manager');
    stocker = await addUser(db, 'manager');
    reporter = await addUser(db, 'manager');
    await db.query(`update shop_members set role_id = 'nocat' where user_id = $1`, [limited]);
    await db.query(`update shop_members set role_id = 'stockonly' where user_id = $1`, [stocker]);
    await db.query(`update shop_members set role_id = 'repo' where user_id = $1`, [reporter]);
  });

  it('definitions and recipes need `catalog`; ingredient stock needs `stock`; the usage report needs `reports`', async () => {
    await saveRecipe('vbun', 10, 'when_sold', [[flour, 400]]);
    expect(await fail(limited, 'bo_ingredient_save', { name: 'X', base_unit: 'g' })).toMatch(/no permission \(catalog\)/);
    expect(await fail(limited, 'bo_recipe_save', { variant_id: 'vbun', yield_qty: 1, use_mode: 'when_sold', lines: [{ ingredient_id: flour, qty: 1 }] })).toMatch(/no permission \(catalog\)/);
    await expect(as(db, limited, (tx) => tx.query(`select bo_recipe_delete('vbun')`))).rejects.toThrow(/no permission \(catalog\)/);
    await expect(as(db, limited, (tx) => tx.query(`select bo_recipe_apply_cost('vbun')`))).rejects.toThrow(/no permission \(catalog\)/);
    await expect(as(db, limited, (tx) => tx.query(`select bo_ingredient_delete($1)`, [flour]))).rejects.toThrow(/no permission \(catalog\)/);
    // The stock-only role can count stock but not define ingredients or change recipes.
    expect((await call<{ status: string }>(stocker, 'bo_ingredient_move', { request_id: 'a', ingredient_id: flour, outlet_id: A, kind: 'stock_in', qty: 100 })).status).toBe('ok');
    expect(await fail(stocker, 'bo_ingredient_save', { name: 'X', base_unit: 'g' })).toMatch(/no permission \(catalog\)/);
    expect(await fail(reporter, 'bo_ingredient_move', { request_id: 'b', ingredient_id: flour, outlet_id: A, kind: 'stock_in', qty: 100 })).toMatch(/no permission \(stock\)/);
    await expect(as(db, stocker, (tx) => tx.query(`select bo_ingredient_usage(current_date, current_date, null)`))).rejects.toThrow(/no permission \(reports\)/);
    await expect(as(db, reporter, (tx) => tx.query(`select bo_ingredient_usage(current_date, current_date, null)`))).resolves.toBeDefined();
    // Reading: a role needs one of the permissions behind the screen.
    expect((await as(db, reporter, (tx) => tx.query(`select 1 from ingredients`))).rows).toHaveLength(0);
    expect((await as(db, stocker, (tx) => tx.query(`select 1 from ingredients`))).rows.length).toBeGreaterThan(0);
    expect((await as(db, reporter, (tx) => tx.query(`select 1 from recipes`))).rows).toHaveLength(0);
  });

  it('a tablet can call none of them, and a plain staff member cannot', async () => {
    for (const fn of ['bo_ingredient_save', 'bo_ingredient_move', 'bo_recipe_save']) {
      expect(await fail(t1, fn, {})).toMatch(/not owner|permission denied|no permission/i);
    }
    await expect(as(db, t1, (tx) => tx.query(`select 1 from ingredients`))).resolves.toBeDefined();
    expect((await as(db, t1, (tx) => tx.query(`select 1 from ingredients`))).rows).toHaveLength(0);
    const staffUser = await addUser(db, 'staff');
    expect(await fail(staffUser, 'bo_ingredient_save', { name: 'x', base_unit: 'g' })).toMatch(/not owner|no permission/i);
  });

  it('tablets receive no ingredient, recipe or supplier data: nothing of it is in the change log or the pull', async () => {
    await saveRecipe('vbun', 10, 'when_sold', [[flour, 400]]);
    await call(owner, 'bo_ingredient_move', { request_id: 'a', ingredient_id: flour, outlet_id: A, kind: 'stock_in', qty: 100 });
    expect(await rows(`select 1 from change_log where table_name in ('ingredients', 'ingredient_movements', 'recipes', 'recipe_lines')`)).toHaveLength(0);
    const page = await as(db, t1, async (tx) => (await tx.query<{ r: { changes: Array<{ table: string; row: Json }> } }>(`select sync_pull(0, 1000) as r`)).rows[0]!.r);
    expect(JSON.stringify(page)).not.toMatch(/ingredient_|recipe|Flour|8500|cost_per_purchase/);
    // The only thing a tablet learns is the made-to-order flag on the variant row.
    const vrow = page.changes.find((c) => c.table === 'variants' && c.row.id === 'vbun');
    expect(vrow?.row).toMatchObject({ made_to_order: true });
  });
});

describe('purchase orders with ingredient lines', () => {
  let sup: string;
  const po = (lines: Json[], over: Json = {}) =>
    call<{ id: string; totalSen: number; label: string }>(owner, 'bo_po_save', { request_id: randomUUID(), supplier_id: sup, reference: '', remark: '', lines, ...over });
  const receive = (poId: string, lines: Json[], over: Json = {}, user = owner) =>
    call<{ status: string; poStatus: string }>(user, 'bo_po_receive', { po_id: poId, request_id: randomUUID(), lines, ...over });

  beforeEach(async () => {
    sup = (await call<{ id: string }>(owner, 'bo_supplier_save', { name: 'Mill Co' })).id;
    B = ((await call<{ id: string }>(owner, 'bo_save_outlet', { name: 'Mall', code: 'MALL' }))).id;
  });

  it('orders ingredients in purchase units next to item lines; the total is exact (no division by the pack size)', async () => {
    const o = await po([{ variant_id: 'v1', qty: 10, unit_cost_sen: 200 }, { ingredient_id: flour, qty: 3, unit_cost_sen: 8500 }, { ingredient_id: sugar, qty: 7, unit_cost_sen: 450 }]);
    expect(o.totalSen).toBe(2000 + 25500 + 3150);
    expect(await rows(`select line_kind, qty_ordered, unit_cost_sen, line_total_sen, pack_size, description from purchase_order_lines where po_id = $1 order by line_no`, [o.id])).toEqual([
      { line_kind: 'variant', qty_ordered: 10, unit_cost_sen: 200, line_total_sen: 2000, pack_size: null, description: expect.stringContaining('LOAF-1') },
      { line_kind: 'ingredient', qty_ordered: 3, unit_cost_sen: 8500, line_total_sen: 25500, pack_size: 25000, description: 'Flour (FLR) - 25 kg bag' },
      { line_kind: 'ingredient', qty_ordered: 7, unit_cost_sen: 450, line_total_sen: 3150, pack_size: 1000, description: 'Sugar - 1 kg bag' },
    ]);
  });

  it('refuses a repeated, unknown, switched-off or other-shop ingredient and a line with both kinds missing', async () => {
    expect(await fail(owner, 'bo_po_save', { request_id: randomUUID(), supplier_id: sup, lines: [{ ingredient_id: flour, qty: 1, unit_cost_sen: 1 }, { ingredient_id: flour, qty: 1, unit_cost_sen: 1 }] })).toMatch(/twice/);
    expect(await fail(owner, 'bo_po_save', { request_id: randomUUID(), supplier_id: sup, lines: [{ ingredient_id: randomUUID(), qty: 1, unit_cost_sen: 1 }] })).toMatch(/unknown ingredient/);
    expect(await fail(owner, 'bo_po_save', { request_id: randomUUID(), supplier_id: sup, lines: [{ qty: 1, unit_cost_sen: 1 }] })).toMatch(/bad payload/);
    expect(await fail(owner, 'bo_po_save', { request_id: randomUUID(), supplier_id: sup, lines: [{ ingredient_id: 'nope', qty: 1, unit_cost_sen: 1 }] })).toMatch(/bad payload|unknown ingredient/);
    await call(owner, 'bo_ingredient_save', { id: sugar, name: 'Sugar', active: false });
    expect(await fail(owner, 'bo_po_save', { request_id: randomUUID(), supplier_id: sup, lines: [{ ingredient_id: sugar, qty: 1, unit_cost_sen: 1 }] })).toMatch(/switched off/);
    const other = await addShop(db, 'Other');
    const owner2 = await addUser(db, 'owner', undefined, other);
    const theirs = await saveIng('Theirs', 'g', {}, owner2);
    expect(await fail(owner, 'bo_po_save', { request_id: randomUUID(), supplier_id: sup, lines: [{ ingredient_id: theirs, qty: 1, unit_cost_sen: 1 }] })).toMatch(/unknown ingredient/);
  });

  it('receiving writes supplier_in ingredient movements at the order outlet, converts purchase units to base units, and marks the order received', async () => {
    const o = await po([{ variant_id: 'v1', qty: 10, unit_cost_sen: 200 }, { ingredient_id: flour, qty: 3, unit_cost_sen: 8500 }], { outlet_id: B });
    await call(owner, 'bo_po_transition', { id: o.id, action: 'send' });
    const lines = await rows<{ id: string; ingredient_id: string | null }>(`select id, ingredient_id from purchase_order_lines where po_id = $1 order by line_no`, [o.id]);
    const r = await receive(o.id, [{ po_line_id: lines[0]!.id, qty: 10 }, { po_line_id: lines[1]!.id, qty: 2 }]);
    expect(r.poStatus).toBe('partly_received');
    expect(await stock(flour, B)).toBe(50000);
    expect(await stock(flour, A)).toBe(0);
    expect(await rows(`select type, qty, purchase_qty, purchase_unit_cost_sen, pack_size, supplier_name, outlet_id from ingredient_movements where ingredient_id = $1`, [flour])).toEqual([
      { type: 'supplier_in', qty: 50000, purchase_qty: 2, purchase_unit_cost_sen: 8500, pack_size: 25000, supplier_name: 'Mill Co', outlet_id: B },
    ]);
    // Item lines still write their stock movement at the same outlet.
    expect(await one(`select outlet_id, qty from stock_movements where type = 'supplier_in' and variant_id = 'v1'`)).toEqual({ outlet_id: B, qty: 10 });
    // The receipt line remembers it is an ingredient; a second receipt finishes the order.
    expect(await rows(`select line_kind, qty, pack_size from purchase_receipt_lines where ingredient_id = $1`, [flour])).toEqual([{ line_kind: 'ingredient', qty: 2, pack_size: 25000 }]);
    expect((await receive(o.id, [{ po_line_id: lines[1]!.id, qty: 1 }])).poStatus).toBe('received');
    expect(await stock(flour, B)).toBe(75000);
  });

  it('is safe to retry, refuses more than ordered unless confirmed, and cost updates need `catalog`', async () => {
    const o = await po([{ ingredient_id: flour, qty: 2, unit_cost_sen: 8500 }]);
    await call(owner, 'bo_po_transition', { id: o.id, action: 'send' });
    const lid = (await rows<{ id: string }>(`select id from purchase_order_lines where po_id = $1`, [o.id]))[0]!.id;
    const req = randomUUID();
    const r1 = await receive(o.id, [{ po_line_id: lid, qty: 1 }], { request_id: req });
    const r2 = await receive(o.id, [{ po_line_id: lid, qty: 1 }], { request_id: req });
    expect(r2.status).toBe('duplicate');
    expect(r1.status).toBe('ok');
    expect(await stock(flour, A)).toBe(25000);
    expect(await fail(owner, 'bo_po_receive', { po_id: o.id, request_id: randomUUID(), lines: [{ po_line_id: lid, qty: 5 }] })).toMatch(/more than ordered/);
    await receive(o.id, [{ po_line_id: lid, qty: 5 }], { confirm_over: true });
    expect(await stock(flour, A)).toBe(25000 * 6);
    // update_cost sets the ingredient's own cost per purchase unit (the same cost an item line would set on the item).
    const o2 = await po([{ ingredient_id: flour, qty: 1, unit_cost_sen: 9200 }]);
    await call(owner, 'bo_po_transition', { id: o2.id, action: 'send' });
    const lid2 = (await rows<{ id: string }>(`select id from purchase_order_lines where po_id = $1`, [o2.id]))[0]!.id;
    await receive(o2.id, [{ po_line_id: lid2, qty: 1 }]);
    expect(await one(`select cost_per_purchase_unit_sen as c from ingredients where id = $1`, [flour])).toEqual({ c: 8500 });
    const o3 = await po([{ ingredient_id: flour, qty: 1, unit_cost_sen: 9200 }]);
    await call(owner, 'bo_po_transition', { id: o3.id, action: 'send' });
    const lid3 = (await rows<{ id: string }>(`select id from purchase_order_lines where po_id = $1`, [o3.id]))[0]!.id;
    await receive(o3.id, [{ po_line_id: lid3, qty: 1, update_cost: true }]);
    expect(await one(`select cost_per_purchase_unit_sen as c from ingredients where id = $1`, [flour])).toEqual({ c: 9200 });
  });

  it('a purchasing-only manager can order and receive ingredients, but not set their cost', async () => {
    await db.exec(`insert into shop_roles (id, shop_id, name, permissions, max_discount_pct) values ('buyonly', '${DEFAULT_SHOP}', 'Buyer', array['purchasing'], 0)`);
    const buyer = await addUser(db, 'manager');
    await db.query(`update shop_members set role_id = 'buyonly' where user_id = $1`, [buyer]);
    const o = await call<{ id: string }>(buyer, 'bo_po_save', { request_id: randomUUID(), supplier_id: sup, lines: [{ ingredient_id: flour, qty: 1, unit_cost_sen: 8500 }] });
    await call(buyer, 'bo_po_transition', { id: o.id, action: 'send' });
    const lid = (await rows<{ id: string }>(`select id from purchase_order_lines where po_id = $1`, [o.id]))[0]!.id;
    expect(await fail(buyer, 'bo_po_receive', { po_id: o.id, request_id: randomUUID(), lines: [{ po_line_id: lid, qty: 1, update_cost: true }] })).toMatch(/no permission \(catalog\)/);
    expect((await receive(o.id, [{ po_line_id: lid, qty: 1 }], {}, buyer)).poStatus).toBe('received');
    expect(await stock(flour)).toBe(25000);
  });

  it('an order line cannot be rewritten once the order is sent', async () => {
    const o = await po([{ ingredient_id: flour, qty: 2, unit_cost_sen: 8500 }]);
    await call(owner, 'bo_po_transition', { id: o.id, action: 'send' });
    await expect(db.query(`update purchase_order_lines set pack_size = 1 where po_id = $1`, [o.id])).rejects.toThrow(/only a draft/);
    await expect(db.query(`update purchase_order_lines set qty_received = 1, ingredient_id = $2 where po_id = $1`, [o.id, sugar])).rejects.toThrow();
  });
});
