import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import { addAuthUser, as, bootServer } from './harness';

/*
 * A brand-new database (the normal self-host and hosted install): every migration runs on a server with no rows,
 * no legacy shop is made, no column default points at a missing shop, and create_shop then works.
 */
describe('migrations on an empty database', () => {
  let db: PGlite;
  beforeAll(async () => {
    db = await bootServer({ emptyDatabase: true });
  }, 120_000);
  afterAll(async () => {
    await db.close();
  });

  it('ran the full chain from the first migration file', async () => {
    const files = readdirSync(join(import.meta.dirname, '..', '..', 'supabase', 'migrations')).filter((f) => f.endsWith('.sql')).sort();
    expect(files[0]).toBe('20261121000100_core.sql');
    expect(files.length).toBeGreaterThan(30);
    // Objects from the first and the last migration both exist on this fresh PGlite.
    expect((await db.query(`select to_regclass('public.settings') is not null as a, to_regprocedure('public.create_shop(text)') is not null as b`)).rows).toEqual([{ a: true, b: true }]);
  });

  it('makes no shop and leaves no shop_id column default', async () => {
    expect((await db.query('select 1 from shops')).rows).toHaveLength(0);
    const d = await db.query<{ t: string }>(
      `select table_name as t from information_schema.columns where table_schema = 'public' and column_name = 'shop_id' and column_default is not null`,
    );
    expect(d.rows).toEqual([]);
  });

  it('lets a new user create a shop, then work in it', async () => {
    const u = await addAuthUser(db, 'first@owner.test');
    const id = await as(db, u, async (tx) => (await tx.query<{ r: string }>(`select create_shop_accepting('First shop', '2026-12-26') as r`)).rows[0]!.r);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    const who = await as(db, u, async (tx) => (await tx.query<{ r: { shopId: string } }>(`select bo_whoami() as r`)).rows[0]!.r);
    expect(who.shopId).toBe(id);
    const s = (await db.query<{ n: number }>(`select count(*)::int as n from settings where shop_id = $1`, [id])).rows[0]!.n;
    expect(s).toBe(1);
    // A new trial shop is writable: the first category and item write succeed.
    await as(db, u, async (tx) => {
      await tx.query(`insert into categories (id, name, sort_order) values ('c1', 'Bread', 0)`);
      await tx.query(`insert into items (id, name, category_id) values ('i1', 'Loaf', 'c1')`);
    });
    expect((await db.query(`select shop_id from items where id = 'i1'`)).rows).toEqual([{ shop_id: id }]);
  });
});
