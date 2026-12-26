import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { as, sharedServer } from './harness';
import { seedPushServer } from './fixtures';

type Row = Record<string, unknown>;

const row = (over: Row = {}): Row => ({
  line: 2, action: 'create', category: 'Pastry', item: 'Bun', variant: 'Plain', sku: 'BUN-1',
  price_sen: 200, cost_sen: 80, low_stock_threshold: 4, clearance_sen: null, variant_id: null, ...over,
});

describe('bo_import_items', () => {
  let db: PGlite;
  let owner: string;
  let t1: string;
  const server = sharedServer({ supabaseDefaults: true });
  beforeEach(async () => {
    db = server();
    ({ owner, t1 } = await seedPushServer(db));
    await db.exec(`
      insert into categories (id, name, sort_order, active) values ('cx', 'Old', 2, false);
      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, low_stock_threshold)
        values ('v2', 'LOAF-2', 'i1', 'c1', 'Half', 300, 120, 2);
    `);
  });

  const run = (rows: Row[], user: string | null = owner): Promise<{ created: number; updated: number }> =>
    as(db, user, async (tx) =>
      (await tx.query<{ r: { created: number; updated: number } }>(`select bo_import_items($1::jsonb) as r`, [JSON.stringify(rows)])).rows[0]!.r,
    );
  const n = async (table: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ${table}`)).rows[0]!.n;
  const counts = async () => [await n('categories'), await n('items'), await n('variants')];

  it('creates the category, item, variant and a clearance version, and returns the counts', async () => {
    const r = await run([row({ clearance_sen: 150 })]);
    expect(r).toEqual({ created: 1, updated: 0 });
    const v = (await db.query(`select v.sku, v.name, v.price_sen, v.cost_sen, v.low_stock_threshold, v.active, c.name as cat, i.name as item
      from variants v join items i on i.id = v.item_id join categories c on c.id = v.category_id where v.sku = 'BUN-1'`)).rows[0];
    expect(v).toMatchObject({ name: 'Plain', price_sen: 200, cost_sen: 80, low_stock_threshold: 4, active: true, cat: 'Pastry', item: 'Bun' });
    const cl = (await db.query(`select name, price_sen, cost_sen, is_clearance, active, sku from variants where clearance_of_variant_id = (select id from variants where sku = 'BUN-1')`)).rows[0];
    expect(cl).toMatchObject({ name: 'Plain (Clearance)', price_sen: 150, cost_sen: 80, is_clearance: true, active: true, sku: 'BUN-1-CL' });
  });

  it('shares a new category and item between rows and reuses existing ones by name, ignoring case', async () => {
    await run([
      row({ sku: 'B-1' }), row({ line: 3, variant: 'Seeded', sku: 'B-2' }),
      row({ line: 4, category: ' bread ', item: 'LOAF', variant: 'Quarter', sku: 'L-H' }),
    ]);
    expect(await n('categories')).toBe(3);
    expect(await n('items')).toBe(2);
    expect((await db.query(`select item_id from variants where sku = 'L-H'`)).rows[0]).toEqual({ item_id: 'i1' });
  });

  it('updates a variant (price, cost, threshold, name) and keeps what the file left blank', async () => {
    const r = await run([row({ action: 'update', variant_id: 'v2', sku: 'LOAF-2', category: 'Ignored', item: 'Ignored', variant: 'Half loaf', price_sen: 350, cost_sen: null, low_stock_threshold: null })]);
    expect(r).toEqual({ created: 0, updated: 1 });
    expect((await db.query(`select name, price_sen, cost_sen, low_stock_threshold, item_id from variants where id = 'v2'`)).rows[0])
      .toEqual({ name: 'Half loaf', price_sen: 350, cost_sen: 120, low_stock_threshold: 2, item_id: 'i1' });
    expect(await n('items')).toBe(1);
  });

  it('adds a clearance to an existing variant and refuses a price under the existing clearance', async () => {
    await run([row({ action: 'update', variant_id: 'v2', sku: 'LOAF-2', variant: 'Half', price_sen: 300, clearance_sen: 200 })]);
    expect((await db.query(`select price_sen, active from variants where clearance_of_variant_id = 'v2'`)).rows[0]).toEqual({ price_sen: 200, active: true });
    // v1 already has a clearance at 200: its price cannot drop below that
    await expect(run([row({ action: 'update', variant_id: 'v1', sku: 'LOAF-1', variant: 'Whole', price_sen: 150, clearance_sen: null })])).rejects.toThrow(/line 2.*clearance/i);
  });

  describe('all or nothing', () => {
    it('leaves nothing written when a bad row comes late in the file', async () => {
      const before = await counts();
      const rows = [
        row({ sku: 'A-1', clearance_sen: 100 }),
        row({ line: 3, category: 'Drinks', item: 'Tea', variant: 'Hot', sku: 'A-2' }),
        row({ line: 4, action: 'update', variant_id: 'v1', sku: 'LOAF-1', variant: 'Whole', price_sen: 777 }),
        row({ line: 5, variant: 'Bad', sku: 'A-3', price_sen: -1 }),
      ];
      await expect(run(rows)).rejects.toThrow('rejected: line 5');
      expect(await counts()).toEqual(before);
      expect((await db.query(`select price_sen from variants where id = 'v1'`)).rows[0]).toEqual({ price_sen: 450 });
      expect(await n('variants')).toBe(before[2]);
    });

    it('rolls back when a SKU repeats within the file, in any letter case', async () => {
      const before = await counts();
      await expect(run([row({ sku: 'SAME' }), row({ line: 3, variant: 'Other', sku: 'same' })])).rejects.toThrow(/line 3.*SKU/);
      expect(await counts()).toEqual(before);
    });
  });

  describe('re-validates on the server', () => {
    const bad: Array<[string, Row, RegExp]> = [
      ['a blank category', { category: '  ' }, /line 2.*category/i],
      ['a blank item', { item: '' }, /line 2.*item/i],
      ['a blank variant name', { variant: ' ' }, /line 2.*variant/i],
      ['a blank SKU on a new row', { sku: '' }, /line 2.*SKU/i],
      ['a fractional price', { price_sen: 1.5 }, /line 2.*price/i],
      ['a price sent as text', { price_sen: '200' }, /line 2.*price/i],
      ['a negative cost', { cost_sen: -1 }, /line 2.*cost/i],
      ['a fractional threshold', { low_stock_threshold: 0.5 }, /line 2.*threshold/i],
      ['a negative clearance', { clearance_sen: -5 }, /line 2.*clearance/i],
      ['a clearance above the price', { clearance_sen: 201 }, /line 2.*clearance/i],
      ['an unknown action', { action: 'delete' }, /line 2.*action/i],
      ['an SKU already in the catalog (any case)', { sku: 'loaf-1' }, /line 2.*SKU/i],
      ['an archived category', { category: 'Old' }, /line 2.*archived/i],
      ['a variant name that already exists under the item', { category: 'Bread', item: 'Loaf', variant: 'whole', sku: 'NEW' }, /line 2.*already exists/i],
      ['an update of a variant that is not there', { action: 'update', variant_id: 'nope', sku: 'x' }, /line 2.*not found/i],
    ];
    it.each(bad)('rejects %s and writes nothing', async (_name, over, message) => {
      const before = await counts();
      await expect(run([row(over)])).rejects.toThrow(message);
      expect(await counts()).toEqual(before);
    });

    it('rejects anything that is not an array of rows', async () => {
      await expect(as(db, owner, (tx) => tx.query(`select bo_import_items('{"a":1}'::jsonb)`))).rejects.toThrow('rejected: bad rows');
      await expect(as(db, owner, (tx) => tx.query(`select bo_import_items(null)`))).rejects.toThrow('rejected: bad rows');
    });

    it('refuses to update a clearance version', async () => {
      await expect(run([row({ action: 'update', variant_id: 'v1c', sku: 'x', variant: 'y' })])).rejects.toThrow(/line 2.*clearance/i);
    });
  });

  it('is owner only and closed to anon', async () => {
    await expect(run([row()], t1)).rejects.toThrow('rejected: not owner');
    await expect(run([row()], null)).rejects.toThrow(/permission denied/);
  });
});
