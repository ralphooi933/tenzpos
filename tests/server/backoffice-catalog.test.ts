import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { sharedServer } from './harness';

describe('backoffice catalog rules', () => {
  let db: PGlite;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    await db.exec(`
      insert into categories (id, name) values ('c1', 'Bread'), ('c2', 'Pastry');
      insert into items (id, name, category_id) values ('i1', 'Loaf', 'c1'), ('i2', 'Bun', 'c1');
      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen)
        values ('v1', 'LOAF-1', 'i1', 'c1', 'Whole', 450, 200), ('v2', 'BUN-1', 'i2', 'c1', 'Plain', 300, 100);
    `);
  });

  const variantRow = (sql: string, params: unknown[] = []) => db.query(sql, params);

  it('stores the item category on a variant whatever category_id was supplied', async () => {
    await db.query(
      `insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen)
       values ('v3', 'LOAF-2', 'i1', 'c2', 'Half', 250, 100)`,
    );
    const r = await variantRow(`select category_id from variants where id = 'v3'`);
    expect(r.rows).toEqual([{ category_id: 'c1' }]);
  });

  it('re-derives the category when a variant moves to another item or is edited', async () => {
    await db.query(`update items set category_id = 'c2' where id = 'i2'`);
    await db.query(`update variants set item_id = 'i2', category_id = 'c1' where id = 'v1'`);
    const r = await variantRow(`select category_id from variants where id = 'v1'`);
    expect(r.rows).toEqual([{ category_id: 'c2' }]);
  });

  it('rejects a variant for an unknown item', async () => {
    await expect(
      db.query(
        `insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen)
         values ('v9', 'X-1', 'nope', 'c1', 'X', 1, 1)`,
      ),
    ).rejects.toThrow(/rejected: unknown item/);
  });

  it('moves an item category onto its variants and logs them for the tablet', async () => {
    await db.query(`insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, is_clearance, clearance_of_variant_id)
      values ('v1c', 'LOAF-1-CL', 'i1', 'c1', 'Whole (Clearance)', 200, 200, true, 'v1')`);
    const before = (await db.query<{ m: string }>(`select coalesce(max(seq), 0)::text as m from change_log`)).rows[0]!.m;
    await db.query(`update items set category_id = 'c2' where id = 'i1'`);
    const cats = await db.query(`select id, category_id from variants where item_id = 'i1' order by id`);
    expect(cats.rows).toEqual([
      { id: 'v1', category_id: 'c2' },
      { id: 'v1c', category_id: 'c2' },
    ]);
    const log = await db.query(
      `select table_name, row_id, op from change_log where seq > $1::bigint and table_name = 'variants' order by row_id`,
      [before],
    );
    expect(log.rows).toEqual([
      { table_name: 'variants', row_id: 'v1', op: 'upsert' },
      { table_name: 'variants', row_id: 'v1c', op: 'upsert' },
    ]);
    // An item update that does not change the category leaves variants alone.
    const mid = (await db.query<{ m: string }>(`select max(seq)::text as m from change_log`)).rows[0]!.m;
    await db.query(`update items set name = 'Loaf!' where id = 'i1'`);
    const none = await db.query(`select 1 from change_log where seq > $1::bigint and table_name = 'variants'`, [mid]);
    expect(none.rows).toHaveLength(0);
  });

  const clearance = (id: string, item: string, of: string | null, flag = true, sku = `${id}-SKU`) =>
    db.query(
      `insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, is_clearance, clearance_of_variant_id)
       values ($1, $2, $3, 'c1', 'Clr', 100, 100, $4, $5)`,
      [id, sku, item, flag, of],
    );

  it('accepts one clearance variant of a base on the same item', async () => {
    await clearance('c-ok', 'i1', 'v1');
    const r = await db.query(`select is_clearance, clearance_of_variant_id from variants where id = 'c-ok'`);
    expect(r.rows).toEqual([{ is_clearance: true, clearance_of_variant_id: 'v1' }]);
  });

  it('rejects is_clearance true with no link, and a link with is_clearance false', async () => {
    await expect(clearance('c1x', 'i1', null)).rejects.toThrow(/violates check constraint/);
    await expect(clearance('c2x', 'i1', 'v1', false)).rejects.toThrow(/violates check constraint/);
  });

  it('rejects a second clearance for one base', async () => {
    await clearance('c-a', 'i1', 'v1');
    await expect(clearance('c-b', 'i1', 'v1')).rejects.toThrow(/duplicate key|unique/);
  });

  it('rejects a clearance on another item than its base', async () => {
    await expect(clearance('c-x', 'i2', 'v1')).rejects.toThrow(/rejected: bad clearance link/);
  });

  it('rejects a clearance of a clearance, and a link to a missing variant', async () => {
    await clearance('c-a', 'i1', 'v1');
    await expect(clearance('c-aa', 'i1', 'c-a')).rejects.toThrow(/rejected: bad clearance link/);
    await expect(clearance('c-m', 'i1', 'missing')).rejects.toThrow();
  });

  it('rejects turning a base that has a clearance into a clearance itself', async () => {
    await clearance('c-a', 'i1', 'v1');
    await db.query(`insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen)
      values ('v1b', 'LOAF-B', 'i1', 'c1', 'B', 1, 1)`);
    await expect(
      db.query(`update variants set is_clearance = true, clearance_of_variant_id = 'v1b' where id = 'v1'`),
    ).rejects.toThrow(/rejected: bad clearance link/);
  });
});
