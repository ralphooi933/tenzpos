import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addShop, addUser, as, DEFAULT_SHOP, sharedServer } from './harness';
import * as fx from './fixtures';
import { resetReceipts, saleAction, shift, shiftAction, type Json } from './fixtures';

/*
 * Stock-takes (stage 4d): count sheets per outlet, the variance method (count against the stock at the moment the line was
 * counted), uncounted lines, blind counts, posting, retries, permission and tenant walls.
 * Fixtures: v1 (loaf, RM2.00), v2 (bun, RM1.00, another category), vflour (weighed per kg, RM12.50/kg), vold (inactive, no stock).
 */
let db: PGlite;
let owner: string;
let t1: string;
let A: string;
let B: string;
const server = sharedServer({ supabaseDefaults: true });
const rows = async <T = Json>(sql: string, params: unknown[] = []): Promise<T[]> => (await db.query<T>(sql, params)).rows;
const one = <T = Json>(sql: string, params: unknown[] = []) => fx.one<T>(db, sql, params);
const call = <T = Json>(fn: string, p: unknown, user = owner): Promise<T> =>
  as(db, user, async (tx) => (await tx.query<{ r: T }>(`select ${fn}($1::jsonb) as r`, [JSON.stringify(p)])).rows[0]!.r);
const fail = (fn: string, p: unknown, user = owner): Promise<string> => call(fn, p, user).then(() => 'did not fail', (e: Error) => e.message);
const ago = (ms = 1000) => new Date(Date.now() - ms).toISOString();

type Head = { id: string; label: string; status: string; version: number; duplicate?: boolean; takeNo: number; outletId: string };
type Line = {
  id: string; variantId: string; description: string; category: string; countedQty: number | null; expectedQty: number | null;
  varianceQty: number | null; varianceSen: number | null; unitCostSen: number; countedBy: string;
};
type Doc = Head & {
  blind: boolean; hidden: boolean; scopeLabel: string; outletName: string; lines: Line[];
  summary: { lines: number; counted: number; uncounted: number; matching: number | null; over: number | null; under: number | null; gainSen: number | null; lossSen: number | null; varianceSen: number | null };
};
type Posted = { status: string; stocktakeStatus: string; counted: number; adjusted: number; varianceSen: number; gainSen: number; lossSen: number; uncounted: Array<{ lineId: string; description: string }> };

const newTake = (over: Json = {}, user = owner) => call<Head>('bo_stocktake_save', { request_id: randomUUID(), outlet_id: A, ...over }, user);
const get = (id: string, reveal = false, user = owner) => call<Doc>('bo_stocktake_get', { id, reveal }, user);
const lineOf = async (id: string, variant: string, reveal = true) => (await get(id, reveal)).lines.find((l) => l.variantId === variant)!;
const count = (id: string, lines: Json[], user = owner) => call<{ version: number; changed: number }>('bo_stocktake_count', { id, lines }, user);
const countVariant = async (id: string, variant: string, qty: number | null, user = owner) => {
  const l = await lineOf(id, variant);
  return count(id, [{ line_id: l.id, counted_qty: qty }], user);
};
const post = (id: string, over: Json = {}, user = owner) => call<Posted>('bo_stocktake_post', { id, request_id: randomUUID(), confirm: true, ...over }, user);
/** Reviews the current version and posts it, as the screen does. */
const reviewAndPost = async (id: string, over: Json = {}, user = owner) => post(id, { base_version: (await get(id, true, user)).version, ...over }, user);
const onHand = async (outlet: string, v = 'v1') =>
  (await one<{ n: number }>(`select coalesce(sum(qty), 0)::int as n from stock_movements where outlet_id = $1 and variant_id = $2`, [outlet, v])).n;
const move = (variant: string, outlet: string, type: string, qty: number) =>
  db.query(
    `insert into stock_movements (id, device_id, variant_id, type, qty, unit_cost_sen, created_at, staff_id, outlet_id) values ($1, 'T1', $2, $3, $4, 200, now(), 'stf1', $5)`,
    [randomUUID(), variant, type, qty, outlet],
  );

beforeEach(async () => {
  resetReceipts();
  db = server();
  ({ owner, t1 } = await fx.seedPushServer(db));
  await db.exec(`
    insert into categories (id, name) values ('c2', 'Buns');
    insert into items (id, name, category_id) values ('i2', 'Bun', 'c2');
    insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, sold_by) values ('vflour', 'FLOUR-KG', 'i1', 'c1', 'Flour (kg)', 1800, 1250, 'kg');
    insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen) values ('v2', 'BUN-1', 'i2', 'c2', 'Plain', 100, 100);
    insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, active) values ('vold', 'OLD-1', 'i1', 'c1', 'Old line', 100, 100, false);
    update variants set active = false where id = 'v1c';`); // (the clearance fixture is off the sheet, with no stock)
  A = (await rows<{ id: string }>(`select id from outlets where is_default`))[0]!.id;
  B = (await call<{ id: string }>('bo_save_outlet', { name: 'Mall branch', code: 'MALL' })).id;
  await move('v1', A, 'adjustment', 20);
  await move('v2', A, 'adjustment', 50);
  await move('vflour', A, 'adjustment', 10000);
  await move('v1', B, 'adjustment', 7);
});

describe('count sheets', () => {
  it('are numbered ST-0001 and up, list the active items (and inactive ones that still hold stock), and keep the scope', async () => {
    const a = await newTake();
    const b = await newTake({ category_ids: ['c2'], remark: 'Buns only' });
    expect([a.label, b.label]).toEqual(['ST-0001', 'ST-0002']);
    const all = await get(a.id);
    expect(all.lines.map((l) => l.variantId).sort()).toEqual(['v1', 'v2', 'vflour']); // vold is inactive with no stock
    expect(all.scopeLabel).toBe('All items');
    expect(all.lines.map((l) => l.description)).toEqual(['Bun - Plain (BUN-1)', 'Loaf - Flour (kg) (FLOUR-KG)', 'Loaf - Whole (LOAF-1)']);
    const some = await get(b.id);
    expect(some.lines.map((l) => l.variantId)).toEqual(['v2']);
    expect(some.scopeLabel).toBe('Buns');
    expect(some.lines[0]!.category).toBe('Buns');
    await move('vold', A, 'adjustment', 3);
    expect((await get((await newTake()).id)).lines.map((l) => l.variantId)).toContain('vold');
  });

  it('a retried create gives the same sheet; nothing to count, an unknown category and a bad payload are refused', async () => {
    const req = randomUUID();
    const a = await newTake({ request_id: req });
    expect(await newTake({ request_id: req })).toMatchObject({ id: a.id, duplicate: true });
    expect(await fail('bo_stocktake_save', { request_id: 'r1', outlet_id: A, category_ids: ['nope'] })).toContain('unknown category');
    await db.exec(`insert into categories (id, name) values ('cempty', 'Empty')`);
    expect(await fail('bo_stocktake_save', { request_id: 'r2', outlet_id: A, category_ids: ['cempty'] })).toContain('no items to count');
    expect(await fail('bo_stocktake_save', { request_id: 'r3', outlet_id: A, blind: 'yes' })).toContain('bad payload');
    expect(await fail('bo_stocktake_save', [1])).toContain('bad payload');
    expect((await newTake()).label).toBe('ST-0002');
  });

  it('is for one outlet of this shop that is switched on; a shop with several outlets must name it', async () => {
    const other = await addShop(db, 'Other');
    const [alien] = await rows<{ id: string }>(`select id from outlets where shop_id = $1`, [other]);
    expect(await fail('bo_stocktake_save', { request_id: 'o1', outlet_id: alien!.id })).toContain('unknown outlet');
    expect(await fail('bo_stocktake_save', { request_id: 'o2', outlet_id: randomUUID() })).toContain('unknown outlet');
    expect(await fail('bo_stocktake_save', { request_id: 'o3' })).toContain('outlet required');
    await db.query(`update outlets set active = false where id = $1`, [B]); // (the RPC now refuses while a sheet is open)
    expect(await fail('bo_stocktake_save', { request_id: 'o4', outlet_id: B })).toContain('switched off');
    // with exactly one active outlet, leaving it out means that outlet
    expect((await call<Head>('bo_stocktake_save', { request_id: 'o5' })).outletId).toBe(A);
  });

  it('works for a shop with a single outlet and uses that outlet\'s stock', async () => {
    const solo = await addShop(db, 'Solo');
    const o = await addUser(db, 'owner', undefined, solo);
    await db.exec(`insert into categories (shop_id, id, name) values ('${solo}', 'sc', 'C'); insert into items (shop_id, id, name, category_id) values ('${solo}', 'si', 'I', 'sc');
                   insert into variants (shop_id, id, sku, item_id, category_id, name, price_sen, cost_sen) values ('${solo}', 'sv', 'SV', 'si', 'sc', 'V', 100, 50)`);
    const so = (await rows<{ id: string }>(`select id from outlets where shop_id = $1`, [solo]))[0]!.id;
    await db.query(`insert into stock_movements (id, shop_id, outlet_id, device_id, variant_id, type, qty, created_at, staff_id) values ('solo-1', $1, $2, 'BO', 'sv', 'adjustment', 9, now(), 'x')`, [solo, so]);
    const t = await call<Head>('bo_stocktake_save', { request_id: 'r' }, o);
    await call('bo_stocktake_count', { id: t.id, lines: [{ line_id: (await call<Doc>('bo_stocktake_get', { id: t.id, reveal: true }, o)).lines[0]!.id, counted_qty: 8 }] }, o);
    const r = await call<Posted>('bo_stocktake_post', { id: t.id, request_id: 'p', confirm: true, base_version: 2 }, o);
    expect(r).toMatchObject({ status: 'ok', adjusted: 1, varianceSen: -50 });
  });
});

describe('a request id that is used again', () => {
  it('gives the sheet back for the same contents, even after it changed, and refuses other contents', async () => {
    const body = { request_id: randomUUID(), outlet_id: A, remark: 'first' };
    const a = await call<Head>('bo_stocktake_save', body);
    await call('bo_stocktake_save', { id: a.id, remark: 'edited' });
    expect(await call<Head>('bo_stocktake_save', body)).toMatchObject({ id: a.id, duplicate: true });
    expect(await fail('bo_stocktake_save', { ...body, outlet_id: B })).toContain('request id reused');
    expect(await fail('bo_stocktake_save', { ...body, category_ids: ['c2'] })).toContain('request id reused');
    expect(await fail('bo_stocktake_save', { ...body, blind: true })).toContain('request id reused');
  });
});

describe('counting part-way', () => {
  it('can be saved part-way and continued by another user; each count remembers who counted it', async () => {
    const other = await addUser(db, 'manager');
    const t = await newTake();
    await countVariant(t.id, 'v1', 19);
    const mid = await get(t.id, true);
    expect(mid.summary).toMatchObject({ lines: 3, counted: 1, uncounted: 2 });
    await countVariant(t.id, 'v2', 50, other);
    const after = await get(t.id, true, other);
    expect(after.summary).toMatchObject({ counted: 2, uncounted: 1 });
    expect((await rows<{ by: string }>(`select counted_by_label as by from stock_take_lines where stocktake_id = $1 and counted_qty is not null order by line_no`, [t.id])).map((r) => r.by.includes('@'))).toEqual([true, true]);
    const by = after.lines.filter((l) => l.countedQty !== null).map((l) => l.countedBy);
    expect(new Set(by).size).toBe(2); // two different people
  });

  it('saving the same count again keeps its snapshot; a new count takes a new one; null un-counts', async () => {
    const t = await newTake();
    await countVariant(t.id, 'v1', 19);
    expect((await lineOf(t.id, 'v1')).expectedQty).toBe(20);
    await move('v1', A, 'sale', -2);
    const same = await countVariant(t.id, 'v1', 19);
    expect(same.changed).toBe(0);
    expect((await lineOf(t.id, 'v1')).expectedQty).toBe(20);
    await countVariant(t.id, 'v1', 17);
    expect((await lineOf(t.id, 'v1')).expectedQty).toBe(18);
    await countVariant(t.id, 'v1', null);
    expect(await lineOf(t.id, 'v1')).toMatchObject({ countedQty: null, expectedQty: null });
    expect((await get(t.id, true)).summary.uncounted).toBe(3);
  });

  it('refuses a bad count, a line of another sheet, and counting a sheet that is not a draft', async () => {
    const t = await newTake();
    const l = await lineOf(t.id, 'v1');
    expect(await fail('bo_stocktake_count', { id: t.id, lines: [{ line_id: l.id, counted_qty: -1 }] })).toContain('bad payload');
    expect(await fail('bo_stocktake_count', { id: t.id, lines: [{ line_id: l.id, counted_qty: 1.5 }] })).toContain('bad payload');
    expect(await fail('bo_stocktake_count', { id: t.id, lines: [{ line_id: l.id, counted_qty: '3' }] })).toContain('bad payload');
    expect(await fail('bo_stocktake_count', { id: t.id, lines: [{ line_id: randomUUID(), counted_qty: 1 }] })).toContain('not on this stock-take');
    const t2 = await newTake();
    expect(await fail('bo_stocktake_count', { id: t.id, lines: [{ line_id: (await lineOf(t2.id, 'v1')).id, counted_qty: 1 }] })).toContain('not on this stock-take');
    expect(await fail('bo_stocktake_count', { id: t.id, lines: [] })).toContain('bad payload');
    await call('bo_stocktake_cancel', { id: t2.id });
    expect(await fail('bo_stocktake_count', { id: t2.id, lines: [{ line_id: (await lineOf(t2.id, 'v1')).id, counted_qty: 1 }] })).toContain('cannot be edited');
  });
});

describe('the variance method: the count is compared with the stock when the line was counted', () => {
  it('a sale BEFORE the line is counted is already in the expected figure', async () => {
    const t = await newTake();
    await move('v1', A, 'sale', -2); // sold after the sheet was made, before anyone counted the loaves
    await countVariant(t.id, 'v1', 17); // the shelf holds 17; the system says 18
    expect(await lineOf(t.id, 'v1')).toMatchObject({ expectedQty: 18, varianceQty: -1 });
    const r = await reviewAndPost(t.id);
    expect(r.adjusted).toBe(1);
    expect(await onHand(A)).toBe(17); // 18 - 1
  });

  it('a sale AFTER the line is counted stays a sale: posting corrects the miscount only, not the sale', async () => {
    const t = await newTake();
    await countVariant(t.id, 'v1', 17); // expected 20: three loaves are missing
    await move('v1', A, 'sale', -3); // customers keep buying while the count goes on
    expect(await onHand(A)).toBe(17);
    // against the stock at posting time the count would look right (17 = 17); against the stock when counted it is 3 short
    const r = await reviewAndPost(t.id);
    expect(r).toMatchObject({ adjusted: 1, lossSen: 600 });
    expect(await onHand(A)).toBe(14); // 20 - 3 (sale) - 3 (shrinkage)
    expect(await one(`select qty, type, ref_id, outlet_id from stock_movements where type = 'adjustment' and ref_id = $1`, [t.id])).toEqual({ qty: -3, type: 'adjustment', ref_id: t.id, outlet_id: A });
  });

  it('both at once, with a real tablet sale pushed during the count', async () => {
    await fx.push(db, t1, 'sync_push_shift', shiftAction(shift('sh1', { opened_at: ago(60_000) })));
    const t = await newTake();
    await fx.push(db, t1, 'sync_push_sale', saleAction('s1', { created_at: ago(30_000) })); // 2 loaves, before the count
    await countVariant(t.id, 'v1', 18); // system says 18: nothing lost
    await fx.push(db, t1, 'sync_push_sale', saleAction('s2', { created_at: ago(1000) })); // 2 more, after
    expect(await lineOf(t.id, 'v1')).toMatchObject({ expectedQty: 18, varianceQty: 0 });
    const r = await reviewAndPost(t.id);
    expect(r.adjusted).toBe(0); // no variance, so no movement: the second sale is simply a sale
    expect(await onHand(A)).toBe(16);
    expect(await rows(`select 1 from stock_movements where type = 'adjustment' and ref_id = $1`, [t.id])).toHaveLength(0);
  });

  it('a long-running count: counts taken at different times each use their own snapshot', async () => {
    const t = await newTake();
    await countVariant(t.id, 'v1', 20); // matches at 20
    await move('v1', A, 'sale', -5);
    await move('v2', A, 'sale', -10);
    await countVariant(t.id, 'v2', 38); // system 40: two short
    await move('v2', A, 'supplier_in', 12); // a delivery lands after v2 was counted
    const doc = await get(t.id, true);
    expect(doc.lines.find((l) => l.variantId === 'v1')).toMatchObject({ expectedQty: 20, varianceQty: 0 });
    expect(doc.lines.find((l) => l.variantId === 'v2')).toMatchObject({ expectedQty: 40, varianceQty: -2 });
    await reviewAndPost(t.id);
    expect(await onHand(A, 'v1')).toBe(15);
    expect(await onHand(A, 'v2')).toBe(50 - 10 + 12 - 2);
  });

  it('only the chosen outlet\'s stock counts: another outlet\'s sales and stock do not change the expected figure', async () => {
    const t = await newTake();
    await move('v1', B, 'sale', -4);
    await move('v1', B, 'supplier_in', 100);
    await countVariant(t.id, 'v1', 20);
    expect((await lineOf(t.id, 'v1')).expectedQty).toBe(20);
    const mall = await newTake({ outlet_id: B });
    await countVariant(mall.id, 'v1', 103);
    expect(await lineOf(mall.id, 'v1')).toMatchObject({ expectedQty: 103, varianceQty: 0 });
  });
});

describe('uncounted lines and weighed items', () => {
  it('an uncounted line is never treated as zero: posting lists it and leaves it alone', async () => {
    const t = await newTake();
    await countVariant(t.id, 'v1', 21);
    const r = await reviewAndPost(t.id);
    expect(r).toMatchObject({ status: 'ok', stocktakeStatus: 'posted', counted: 1, adjusted: 1, gainSen: 200, lossSen: 0, varianceSen: 200 });
    expect(r.uncounted.map((u) => u.description).sort()).toEqual(['Bun - Plain (BUN-1)', 'Loaf - Flour (kg) (FLOUR-KG)']);
    expect(await onHand(A, 'v2')).toBe(50);
    expect(await onHand(A, 'vflour')).toBe(10000);
    expect(await onHand(A, 'v1')).toBe(21);
    const posted = await get(t.id);
    expect(posted.summary).toMatchObject({ counted: 1, uncounted: 2 });
    expect(posted.lines.find((l) => l.variantId === 'v2')).toMatchObject({ countedQty: null, varianceQty: null });
  });

  it('a count of zero is a count: the line is written down to zero', async () => {
    const t = await newTake();
    await countVariant(t.id, 'v2', 0);
    const r = await reviewAndPost(t.id);
    expect(r).toMatchObject({ adjusted: 1, lossSen: 5000 });
    expect(await onHand(A, 'v2')).toBe(0);
  });

  it('weighed items are counted in grams and valued once, rounded half up', async () => {
    const t = await newTake();
    await countVariant(t.id, 'vflour', 9250); // 750 g missing at RM12.50/kg = 937.5 -> 938 sen
    expect(await lineOf(t.id, 'vflour')).toMatchObject({ expectedQty: 10000, varianceQty: -750, varianceSen: -938 });
    const r = await reviewAndPost(t.id);
    expect(r).toMatchObject({ lossSen: 938, varianceSen: -938 });
    expect(await onHand(A, 'vflour')).toBe(9250);
    expect(await one(`select unit_cost_sen from stock_movements where type = 'adjustment' and ref_id = $1`, [t.id])).toEqual({ unit_cost_sen: 1250 });
  });

  it('values the variance at the cost of the day it was counted, not a later one', async () => {
    const t = await newTake();
    await countVariant(t.id, 'v1', 18);
    await db.exec(`update variants set cost_sen = 999 where id = 'v1'`);
    const r = await reviewAndPost(t.id);
    expect(r.lossSen).toBe(400);
  });
});

describe('a blind count', () => {
  it('hides the expected quantity and everything worked out from it while it is a draft; the review reveals it; a posted sheet shows it', async () => {
    const t = await newTake({ blind: true });
    await countVariant(t.id, 'v1', 18);
    const seen = await get(t.id);
    expect(seen).toMatchObject({ blind: true, hidden: true });
    expect(seen.lines.every((l) => l.expectedQty === null && l.varianceQty === null && l.varianceSen === null)).toBe(true);
    expect(seen.summary).toMatchObject({ counted: 1, uncounted: 2, gainSen: null, lossSen: null, varianceSen: null, over: null });
    expect(seen.lines.find((l) => l.variantId === 'v1')!.countedQty).toBe(18); // what was counted is still shown
    // nothing about it leaks through the sheet header either
    expect(JSON.stringify(seen)).not.toContain('"expectedQty":20');
    const review = await get(t.id, true);
    expect(review.hidden).toBe(false);
    expect(review.lines.find((l) => l.variantId === 'v1')).toMatchObject({ expectedQty: 20, varianceQty: -2 });
    await post(t.id, { base_version: review.version });
    const done = await get(t.id);
    expect(done.hidden).toBe(false);
    expect(done.lines.find((l) => l.variantId === 'v1')).toMatchObject({ expectedQty: 20, varianceQty: -2 });
  });

  it('the lines table cannot be read directly by anyone signed in, so a blind count cannot be peeked at', async () => {
    const t = await newTake({ blind: true });
    await countVariant(t.id, 'v1', 18);
    await expect(as(db, owner, (tx) => tx.query(`select expected_qty from stock_take_lines`))).rejects.toThrow(/permission denied/);
    await expect(as(db, owner, (tx) => tx.query(`select * from stock_take_lines`))).rejects.toThrow(/permission denied/);
    expect((await as(db, owner, (tx) => tx.query(`select id, status, blind from stock_takes`))).rows).toHaveLength(1);
  });
});

describe('posting', () => {
  it('shows the variance in quantity and value, needs confirmation and the reviewed version, then writes linked adjustments', async () => {
    const t = await newTake();
    await countVariant(t.id, 'v1', 18); // -2 loaves = -400
    await countVariant(t.id, 'v2', 53); // +3 buns = +300
    await countVariant(t.id, 'vflour', 10000); // matches
    const review = await get(t.id, true);
    expect(review.summary).toMatchObject({ counted: 3, uncounted: 0, matching: 1, over: 1, under: 1, gainSen: 300, lossSen: 400, varianceSen: -100 });
    expect(await fail('bo_stocktake_post', { id: t.id, request_id: 'p1', base_version: review.version })).toContain('confirm the variance');
    expect(await fail('bo_stocktake_post', { id: t.id, request_id: 'p2', confirm: false, base_version: review.version })).toContain('confirm the variance');
    expect(await fail('bo_stocktake_post', { id: t.id, request_id: 'p3', confirm: true })).toContain('review the stock-take');
    expect(await onHand(A)).toBe(20);
    const r = await post(t.id, { base_version: review.version });
    expect(r).toMatchObject({ status: 'ok', counted: 3, adjusted: 2, gainSen: 300, lossSen: 400, varianceSen: -100, uncounted: [] });
    expect([await onHand(A, 'v1'), await onHand(A, 'v2'), await onHand(A, 'vflour')]).toEqual([18, 53, 10000]);
    const mv = await rows(`select variant_id, qty, outlet_id, ref_id, reason from stock_movements where ref_id = $1 order by variant_id`, [t.id]);
    expect(mv).toEqual([
      { variant_id: 'v1', qty: -2, outlet_id: A, ref_id: t.id, reason: 'Stock-take ST-0001' },
      { variant_id: 'v2', qty: 3, outlet_id: A, ref_id: t.id, reason: 'Stock-take ST-0001' },
    ]);
    expect(await onHand(B)).toBe(7); // another outlet untouched
    expect(await one(`select status, posted_counted, posted_adjusted, posted_variance_sen from stock_takes where id = $1`, [t.id])).toEqual({
      status: 'posted', posted_counted: 3, posted_adjusted: 2, posted_variance_sen: -100,
    });
  });

  it('is refused when a count changed after it was reviewed, and when nothing is counted', async () => {
    const t = await newTake();
    expect(await fail('bo_stocktake_post', { id: t.id, request_id: 'p', confirm: true, base_version: 1 })).toContain('nothing has been counted');
    await countVariant(t.id, 'v1', 19);
    const seen = (await get(t.id, true)).version;
    await countVariant(t.id, 'v2', 40); // somebody else keeps counting
    expect(await fail('bo_stocktake_post', { id: t.id, request_id: 'p', confirm: true, base_version: seen })).toContain('counts changed since you reviewed');
    expect(await onHand(A)).toBe(20);
    await reviewAndPost(t.id);
  });

  it('is atomic: a failure part-way writes nothing', async () => {
    const t = await newTake();
    await countVariant(t.id, 'v1', 15);
    await countVariant(t.id, 'v2', 40);
    // make the second movement fail: the outlet turns off between review and post
    const review = (await get(t.id, true)).version;
    await db.exec(`create or replace function app.test_boom() returns trigger language plpgsql as $$ begin if new.variant_id = 'v2' and new.type = 'adjustment' then raise exception 'boom'; end if; return new; end $$;
                   create trigger zz_boom before insert on stock_movements for each row execute function app.test_boom();`);
    await expect(post(t.id, { base_version: review })).rejects.toThrow(/boom/);
    await db.exec(`drop trigger zz_boom on stock_movements`);
    expect(await onHand(A)).toBe(20);
    expect(await one(`select status from stock_takes where id = $1`, [t.id])).toEqual({ status: 'draft' });
    expect(await rows(`select 1 from stock_movements where ref_id = $1`, [t.id])).toHaveLength(0);
    await post(t.id, { base_version: review }); // and then it can still be posted
    expect(await onHand(A)).toBe(15);
  });

  it('is safe to retry: the same request id gives back the same result and writes nothing twice', async () => {
    const t = await newTake();
    await countVariant(t.id, 'v1', 15);
    const review = (await get(t.id, true)).version;
    const req = randomUUID();
    const first = await call<Posted>('bo_stocktake_post', { id: t.id, request_id: req, confirm: true, base_version: review });
    const again = await call<Posted>('bo_stocktake_post', { id: t.id, request_id: req, confirm: true, base_version: review });
    expect([first.status, again.status]).toEqual(['ok', 'duplicate']);
    expect(again).toMatchObject({ adjusted: 1, lossSen: 1000, uncounted: first.uncounted });
    expect(await onHand(A)).toBe(15);
    expect(await rows(`select 1 from stock_movements where ref_id = $1`, [t.id])).toHaveLength(1);
    // another request on a posted sheet is refused
    expect(await fail('bo_stocktake_post', { id: t.id, request_id: randomUUID(), confirm: true, base_version: review })).toContain('already posted');
  });

  it('two people posting at once: one posts, the other is told, and the stock moves once', async () => {
    const t = await newTake();
    await countVariant(t.id, 'v1', 15);
    const review = (await get(t.id, true)).version;
    const go = () => call<Posted>('bo_stocktake_post', { id: t.id, request_id: randomUUID(), confirm: true, base_version: review });
    const r = await Promise.allSettled([go(), go()]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(String((r.find((x) => x.status === 'rejected') as PromiseRejectedResult).reason)).toContain('already posted');
    expect(await onHand(A)).toBe(15);
  });

  it('a posted stock-take cannot be edited, counted, cancelled or deleted', async () => {
    const t = await newTake();
    await countVariant(t.id, 'v1', 15);
    await reviewAndPost(t.id);
    const l = await lineOf(t.id, 'v1');
    expect(await fail('bo_stocktake_count', { id: t.id, lines: [{ line_id: l.id, counted_qty: 1 }] })).toContain('cannot be edited');
    expect(await fail('bo_stocktake_save', { id: t.id, remark: 'late' })).toContain('cannot be edited');
    expect(await fail('bo_stocktake_cancel', { id: t.id })).toContain('posted stock-take cannot be cancelled');
    await expect(db.query(`update stock_take_lines set counted_qty = 1 where id = $1`, [l.id])).rejects.toThrow(/cannot be edited/);
    await expect(db.query(`update stock_takes set remark = 'x' where id = $1`, [t.id])).rejects.toThrow(/cannot be edited/);
    await expect(db.query(`delete from stock_takes where id = $1`, [t.id])).rejects.toThrow(/never deleted/);
    await expect(db.query(`delete from stock_take_lines where id = $1`, [l.id])).rejects.toThrow(/cannot be edited/);
  });

  it('a draft can be cancelled (nothing was written to stock); a cancelled one cannot be posted', async () => {
    const t = await newTake();
    await countVariant(t.id, 'v1', 1);
    await call('bo_stocktake_cancel', { id: t.id, reason: 'Wrong day' });
    expect(await one(`select status, cancel_reason from stock_takes where id = $1`, [t.id])).toEqual({ status: 'cancelled', cancel_reason: 'Wrong day' });
    expect(await onHand(A)).toBe(20);
    expect(await fail('bo_stocktake_post', { id: t.id, request_id: 'p', confirm: true, base_version: 1 })).toContain('cancelled stock-take cannot be posted');
  });

  it('refuses to post at a switched-off outlet', async () => {
    const t = await newTake({ outlet_id: B });
    await countVariant(t.id, 'v1', 6);
    const review = (await get(t.id, true)).version;
    await db.query(`update outlets set active = false where id = $1`, [B]); // (the RPC now refuses while a sheet is open)
    expect(await fail('bo_stocktake_post', { id: t.id, request_id: 'p', confirm: true, base_version: review })).toContain('switched off');
    expect(await onHand(B)).toBe(7);
  });

  it('writes audit rows for create, post and cancel', async () => {
    const t = await newTake();
    await countVariant(t.id, 'v1', 15);
    await reviewAndPost(t.id);
    const c = await newTake();
    await call('bo_stocktake_cancel', { id: c.id });
    const a = await rows<{ action: string; after: Json }>(`select action, after from audit_log where action like 'stocktake.%' order by at, id`);
    expect(a.map((x) => x.action)).toEqual(['stocktake.create', 'stocktake.post', 'stocktake.create', 'stocktake.cancel']);
    expect(a[1]!.after).toMatchObject({ stocktake: 'ST-0001', counted: 1, uncounted: 2, adjusted: 1, loss_sen: 1000 });
    // the movement itself is audited like any stock adjustment
    expect((await rows(`select 1 from audit_log where action = 'stock.adjustment' and entity_id in (select id from stock_movements where ref_id = $1)`, [t.id])).length).toBe(1);
  });
});

describe('permission', () => {
  let limited: string;
  let stocker: string;
  beforeEach(async () => {
    await db.exec(`
      insert into shop_roles (id, shop_id, name, permissions, max_discount_pct) values
        ('nostock', '${DEFAULT_SHOP}', 'No stock', array['catalog', 'purchasing'], 0),
        ('stockonly', '${DEFAULT_SHOP}', 'Stock only', array['stock'], 0);`);
    limited = await addUser(db, 'manager');
    stocker = await addUser(db, 'manager');
    await db.query(`update shop_members set role_id = 'nostock' where user_id = $1`, [limited]);
    await db.query(`update shop_members set role_id = 'stockonly' where user_id = $1`, [stocker]);
  });

  it('every RPC refuses a manager without the stock permission, a tablet and an anonymous caller', async () => {
    const t = await newTake();
    const l = await lineOf(t.id, 'v1');
    const attempts: Array<[string, Json]> = [
      ['bo_stocktake_save', { request_id: randomUUID(), outlet_id: A }],
      ['bo_stocktake_count', { id: t.id, lines: [{ line_id: l.id, counted_qty: 1 }] }],
      ['bo_stocktake_get', { id: t.id }],
      ['bo_stocktake_post', { id: t.id, request_id: randomUUID(), confirm: true, base_version: 1 }],
      ['bo_stocktake_cancel', { id: t.id }],
    ];
    for (const [fn, body] of attempts) {
      expect(await fail(fn, body, limited), fn).toContain('no permission (stock)');
      expect(await fail(fn, body, t1), fn).toContain('rejected: not owner');
      await expect(as(db, null, (tx) => tx.query(`select ${fn}($1::jsonb)`, [JSON.stringify(body)])), fn).rejects.toThrow(/permission denied/);
    }
    expect(await one(`select status from stock_takes where id = $1`, [t.id])).toEqual({ status: 'draft' });
    expect((await as(db, limited, (tx) => tx.query(`select * from stock_takes`))).rows).toHaveLength(0);
  });

  it('a manager with only the stock permission can run the whole flow', async () => {
    const t = await newTake({}, stocker);
    await countVariant(t.id, 'v1', 19, stocker);
    await reviewAndPost(t.id, {}, stocker);
    expect(await onHand(A)).toBe(19);
    expect((await as(db, stocker, (tx) => tx.query(`select * from stock_takes`))).rows).toHaveLength(1);
  });

  it('nobody writes the tables directly', async () => {
    await expect(as(db, owner, (tx) => tx.query(`insert into stock_takes (outlet_id, take_no) values ('${A}', 9)`))).rejects.toThrow(/permission denied/);
    await expect(as(db, owner, (tx) => tx.query(`update stock_takes set remark = 'x'`))).rejects.toThrow(/permission denied/);
    await expect(as(db, owner, (tx) => tx.query(`select * from stocktake_counters`))).rejects.toThrow(/permission denied/);
  });
});

describe('tenant isolation', () => {
  let other: string;
  let o2: string;
  let oA: string;
  beforeEach(async () => {
    other = await addShop(db, 'Other');
    o2 = await addUser(db, 'owner', undefined, other);
    oA = (await rows<{ id: string }>(`select id from outlets where shop_id = $1`, [other]))[0]!.id;
    await db.exec(`insert into categories (shop_id, id, name) values ('${other}', 'oc', 'C'); insert into items (shop_id, id, name, category_id) values ('${other}', 'oi', 'I', 'oc');
                   insert into variants (shop_id, id, sku, item_id, category_id, name, price_sen, cost_sen) values ('${other}', 'ov', 'OV', 'oi', 'oc', 'V', 100, 50)`);
  });

  it('another shop\'s owner sees none of it and cannot act on it', async () => {
    const t = await newTake();
    await countVariant(t.id, 'v1', 15);
    const l = await lineOf(t.id, 'v1');
    expect((await as(db, o2, (tx) => tx.query(`select * from stock_takes`))).rows).toHaveLength(0);
    expect(await fail('bo_stocktake_get', { id: t.id }, o2)).toContain('unknown stock-take');
    expect(await fail('bo_stocktake_count', { id: t.id, lines: [{ line_id: l.id, counted_qty: 1 }] }, o2)).toContain('unknown stock-take');
    expect(await fail('bo_stocktake_post', { id: t.id, request_id: 'r', confirm: true, base_version: 1 }, o2)).toContain('unknown stock-take');
    expect(await fail('bo_stocktake_cancel', { id: t.id }, o2)).toContain('unknown stock-take');
    expect(await fail('bo_stocktake_save', { id: t.id, remark: 'x' }, o2)).toContain('unknown stock-take');
    expect(await fail('bo_stocktake_save', { request_id: 'r', outlet_id: A }, o2)).toContain('unknown outlet');
    expect(await fail('bo_stocktake_save', { request_id: 'r2', outlet_id: oA, category_ids: ['c1'] }, o2)).toContain('unknown category');
    expect(await onHand(A)).toBe(20);
  });

  it('each shop numbers its own sheets and a sheet is stamped with the caller\'s shop', async () => {
    await newTake();
    const first = await call<Head>('bo_stocktake_save', { request_id: 'r' }, o2);
    expect(first.label).toBe('ST-0001');
    expect(await one(`select shop_id from stock_takes where id = $1`, [first.id])).toEqual({ shop_id: other });
    expect(await one(`select shop_id, last_no from stocktake_counters where shop_id = $1`, [DEFAULT_SHOP])).toEqual({ shop_id: DEFAULT_SHOP, last_no: 1 });
    // the other shop's sheet holds only that shop's items
    expect((await call<Doc>('bo_stocktake_get', { id: first.id }, o2)).lines.map((l) => l.variantId)).toEqual(['ov']);
  });

  it('a sheet cannot point at another shop\'s outlet or item, even by direct insert', async () => {
    const t = await newTake();
    await expect(db.query(`insert into stock_takes (shop_id, take_no, outlet_id) values ('${DEFAULT_SHOP}', 77, '${oA}')`)).rejects.toThrow(/foreign key|violates/);
    await expect(db.query(`insert into stock_take_lines (shop_id, stocktake_id, line_no, variant_id) values ('${DEFAULT_SHOP}', '${t.id}', 99, 'ov')`)).rejects.toThrow(/foreign key|violates/);
  });
});

describe('a shop that lapsed is read-only', () => {
  it('refuses the RPCs', async () => {
    await db.query(`update shops set plan = 'starter', plan_status = 'canceled', trial_ends_at = null, current_period_end = now() - interval '30 days' where id = $1`, [DEFAULT_SHOP]);
    const code = await call('bo_stocktake_save', { request_id: 'r', outlet_id: A }).then(() => null, (e: Error & { code?: string }) => e.code);
    expect(code).toBe('PT402');
  });
});

describe('what a tablet pulls', () => {
  it('the tablet at the counted outlet gets the stock-take adjustments, and nobody else\'s', async () => {
    const t = await newTake();
    await countVariant(t.id, 'v1', 18);
    await reviewAndPost(t.id);
    const mall = await newTake({ outlet_id: B });
    await countVariant(mall.id, 'v1', 9);
    await reviewAndPost(mall.id);
    const r = await as(db, t1, async (tx) => (await tx.query<{ r: { changes: Array<{ table: string; row: { type: string; qty: number; ref_id: string } }> } }>(`select sync_pull(0, 500) as r`)).rows[0]!.r);
    const mine = r.changes.filter((c) => c.table === 'stock_movements' && c.row.ref_id === t.id).map((c) => c.row.qty);
    expect(mine).toEqual([-2]);
    expect(r.changes.some((c) => c.table === 'stock_movements' && c.row.ref_id === mall.id)).toBe(false);
  });
});
