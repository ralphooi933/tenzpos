import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addShop, DEFAULT_SHOP, sharedServer } from './harness';

describe('report_device_claim / report_device_release', () => {
  let db: PGlite;
  const server = sharedServer({ supabaseDefaults: true });
  beforeEach(() => {
    db = server();
  });

  const claim = async (date: string, limit = 2, shop = DEFAULT_SHOP): Promise<boolean> => {
    const r = await db.query<{ r: boolean }>(`select report_device_claim($1::uuid, $2::date, $3, now()) as r`, [shop, date, limit]);
    return r.rows[0]!.r;
  };

  it('allows up to the limit per day, per date, and a release gives a slot back', async () => {
    expect(await claim('2026-12-07')).toBe(true);
    expect(await claim('2026-12-07')).toBe(true);
    expect(await claim('2026-12-07')).toBe(false);
    expect(await claim('2026-12-08')).toBe(true);
    await db.exec(`select report_device_release('${DEFAULT_SHOP}'::uuid, '2026-12-07')`);
    expect(await claim('2026-12-07')).toBe(true);
    expect(await claim('2026-12-07')).toBe(false);
  });

  it('counts each shop on its own', async () => {
    const other = await addShop(db);
    expect(await claim('2026-12-07', 1)).toBe(true);
    expect(await claim('2026-12-07', 1)).toBe(false);
    expect(await claim('2026-12-07', 1, other)).toBe(true);
    await db.exec(`select report_device_release('${other}'::uuid, '2026-12-07')`);
    expect(await claim('2026-12-07', 1)).toBe(false);
  });

  it('is not callable by a signed-in user', async () => {
    await expect(
      db.transaction(async (tx) => {
        await tx.exec('set local role authenticated');
        await tx.query(`select report_device_claim('${DEFAULT_SHOP}'::uuid, '2026-12-07'::date, 6, now())`);
      }),
    ).rejects.toThrow();
  });
});
