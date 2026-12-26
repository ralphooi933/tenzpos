import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addAuthUser, as, DEFAULT_SHOP, sharedServer } from './harness';
import { seedPushServer } from './fixtures';
import { resetFixtureSeq, seedSale } from '../backoffice/reportFixtures';

/*
 * bo_sales_summary and bo_top_items run as the signed-in owner (role authenticated, JWT subject set) and reach the
 * private report cores through security definer; the cores themselves cannot be called by any API role.
 */
const server = sharedServer({ supabaseDefaults: true });
let db: PGlite;
let owner: string;
let t1: string;
const D = '2026-11-20';

beforeEach(async () => {
  db = server();
  resetFixtureSeq();
  ({ owner, t1 } = await seedPushServer(db));
  await seedSale(db, { id: 'A', at: `${D}T04:00:00Z`, lines: [{ qty: 2, netSen: 900, costSen: 200 }], method: 'cash' });
});

describe('report cores', () => {
  it('bo_sales_summary and bo_top_items answer an authenticated owner', async () => {
    const s = await as(db, owner, async (tx) => (await tx.query<{ r: Array<{ salesCount: number; salesSen: number }> }>(`select bo_sales_summary($1::date, $1::date) as r`, [D])).rows[0]!.r);
    expect(s.reduce((n, d) => n + d.salesCount, 0)).toBe(1);
    expect(s.reduce((n, d) => n + d.salesSen, 0)).toBeGreaterThan(0);
    const t = await as(db, owner, async (tx) => (await tx.query<{ r: Array<{ qty: number }> }>(`select bo_top_items($1::date, $1::date, 5) as r`, [D])).rows[0]!.r);
    expect(t.length).toBeGreaterThan(0);
    expect(t[0]!.qty).toBe(2);
  });

  it('refuses a tablet and a user with no shop', async () => {
    await expect(as(db, t1, (tx) => tx.query(`select bo_sales_summary($1::date, $1::date)`, [D]))).rejects.toThrow(/rejected/);
    const nobody = await addAuthUser(db);
    await expect(as(db, nobody, (tx) => tx.query(`select bo_top_items($1::date, $1::date, 5)`, [D]))).rejects.toThrow(/rejected/);
  });

  it('cannot be called directly by anon, authenticated (owner or tablet)', async () => {
    const calls = [
      `select sales_summary_core('${DEFAULT_SHOP}', '${D}', '${D}')`,
      `select top_items_core('${DEFAULT_SHOP}', '${D}', '${D}', 5)`,
    ];
    for (const user of [owner, t1, null]) {
      for (const sql of calls) await expect(as(db, user, (tx) => tx.query(sql)), `${user} ${sql}`).rejects.toThrow(/permission denied for function/);
    }
  });
});
