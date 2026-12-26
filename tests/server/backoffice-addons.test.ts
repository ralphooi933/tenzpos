import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addUser, as, sharedServer } from './harness';

interface Change { table: string; id: string; op: string; row: Record<string, unknown> | null }

describe('item add-ons, ingredients and SST on the server', () => {
  let db: PGlite;
  let owner: string;
  let device: string;
  const server = sharedServer({ supabaseDefaults: true });
  beforeEach(async () => {
    db = server();
    owner = await addUser(db, 'owner');
    device = await addUser(db, 'device', 'T1');
    await db.exec(`
      insert into categories (id, name) values ('c1', 'Drinks');
      insert into items (id, name, category_id) values ('i1', 'Iced Coffee', 'c1');`);
  });

  const addon = (tx: { query: PGlite['query'] }, id = 'a1', name = 'Milk', price = 100) =>
    tx.query(`insert into item_addons (id, item_id, name, price_sen, sort_order) values ($1, 'i1', $2, $3, 1)`, [id, name, price]);

  it('defaults: no ingredients, SST applicable', async () => {
    expect((await db.query(`select ingredients, sst_applicable from items where id = 'i1'`)).rows[0]).toEqual({
      ingredients: null,
      sst_applicable: true,
    });
  });

  it('limits ingredients to 500 characters', async () => {
    await db.query(`update items set ingredients = $1 where id = 'i1'`, ['x'.repeat(500)]);
    await expect(db.query(`update items set ingredients = $1 where id = 'i1'`, ['x'.repeat(501)])).rejects.toThrow(
      /items_ingredients_len/,
    );
  });

  it('lets the owner write add-ons', async () => {
    await as(db, owner, (tx) => addon(tx));
    await as(db, owner, (tx) => tx.query(`update item_addons set price_sen = 200 where id = 'a1'`));
    expect((await db.query(`select price_sen from item_addons`)).rows).toEqual([{ price_sen: 200 }]);
    await as(db, owner, (tx) => tx.query(`delete from item_addons where id = 'a1'`));
    expect((await db.query(`select 1 from item_addons`)).rows).toHaveLength(0);
  });

  it('checks name and price', async () => {
    await expect(addon(db, 'a2', ' ', 0)).rejects.toThrow(/check/);
    await expect(addon(db, 'a2', 'x'.repeat(41), 0)).rejects.toThrow(/check/);
    await expect(addon(db, 'a2', 'Free', -1)).rejects.toThrow(/check/);
    await addon(db, 'a2', 'Sugar', 0);
  });

  it('refuses a tablet writing, and anon reading or writing', async () => {
    await expect(as(db, device, (tx) => addon(tx))).rejects.toThrow(/row-level security/);
    await expect(as(db, null, (tx) => addon(tx))).rejects.toThrow(/permission denied/);
    await expect(as(db, null, (tx) => tx.query(`select * from item_addons`))).rejects.toThrow(/permission denied/);
    await addon(db);
    // A tablet reads through sync_pull only, never the table.
    expect((await as(db, device, (tx) => tx.query(`select 1 from item_addons`))).rows).toHaveLength(0);
  });

  it('delivers add-ons, and the new item columns, to a tablet through sync_pull', async () => {
    await db.query(`update items set ingredients = 'Espresso, milk', sst_applicable = false where id = 'i1'`);
    await addon(db);
    const page = (await as(db, device, (tx) => tx.query<{ r: { changes: Change[] } }>(`select sync_pull(0::bigint) as r`))).rows[0]!.r;
    expect(page.changes.find((c) => c.table === 'item_addons')).toMatchObject({
      id: 'a1',
      op: 'upsert',
      row: { item_id: 'i1', name: 'Milk', price_sen: 100, sort_order: 1, active: true },
    });
    expect(page.changes.find((c) => c.table === 'items')!.row).toMatchObject({
      ingredients: 'Espresso, milk',
      sst_applicable: false,
    });
  });

  it('syncs a delete when the item goes with its add-ons', async () => {
    await addon(db);
    const cursor = (await db.query<{ m: string }>(`select max(seq)::text as m from change_log`)).rows[0]!.m;
    await db.query(`delete from item_addons where id = 'a1'`);
    const page = (await as(db, device, (tx) => tx.query<{ r: { changes: Change[] } }>(`select sync_pull($1::bigint) as r`, [cursor]))).rows[0]!.r;
    expect(page.changes.find((c) => c.table === 'item_addons')).toMatchObject({ id: 'a1', op: 'delete' });
  });

  it('cascades add-ons when their item is deleted', async () => {
    await addon(db);
    await db.query(`delete from items where id = 'i1'`);
    expect((await db.query(`select 1 from item_addons`)).rows).toHaveLength(0);
  });
});
