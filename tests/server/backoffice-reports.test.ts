import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { as, sharedServer } from './harness';
import { seedPushServer } from './fixtures';
import { resetFixtureSeq, seedRefund, seedSale } from '../backoffice/reportFixtures';

interface Day {
  date: string; salesSen: number; salesCount: number; refundsSen: number; refundsCount: number; netSen: number;
  revenueSen: number; costSen: number; profitSen: number; sstSen: number; roundingSen: number;
  promotionDiscountSen: number; voucherDiscountSen: number; manualDiscountSen: number;
  byMethod: Record<string, { salesSen: number; refundsSen: number }>;
}
interface Top { variantId: string; name: string; qty: number; netSen: number }

describe('backoffice reports', () => {
  let db: PGlite;
  let owner: string;
  let t1: string;
  const server = sharedServer({ supabaseDefaults: true });
  beforeEach(async () => {
    db = server();
    resetFixtureSeq();
    ({ owner, t1 } = await seedPushServer(db));
  });

  const D = '2026-11-20';
  const D1 = '2026-11-21';
  const noon = (d: string) => `${d}T04:00:00Z`; // 12:00 MYT

  const summary = async (from: string, to: string, user: string | null = owner): Promise<Day[]> =>
    as(db, user, async (tx) =>
      (await tx.query<{ r: Day[] }>(`select bo_sales_summary($1::date, $2::date) as r`, [from, to])).rows[0]!.r,
    );
  const top = async (from: string, to: string, limit?: number, user: string | null = owner): Promise<Top[]> =>
    as(db, user, async (tx) =>
      (
        await tx.query<{ r: Top[] }>(
          limit === undefined ? `select bo_top_items($1::date, $2::date) as r` : `select bo_top_items($1::date, $2::date, $3) as r`,
          limit === undefined ? [from, to] : [from, to, limit],
        )
      ).rows[0]!.r,
    );

  async function workedExample() {
    await seedSale(db, { id: 'A', at: noon(D), lines: [{ qty: 2, netSen: 900, costSen: 200 }], method: 'cash' });
    await seedSale(db, { id: 'B', at: noon(D), lines: [{ qty: 1, netSen: 450, costSen: 200 }], method: 'card' });
    await seedRefund(db, { id: 'R1', saleId: 'A', at: noon(D1), lines: [{ qty: 1, netSen: 450, costSen: 200 }], method: 'cash' });
    await seedSale(db, { id: 'C', at: noon(D1), lines: [{ qty: 2, netSen: 900, costSen: 200 }], method: 'duitnow' });
  }

  describe('bo_sales_summary', () => {
    it('works the example: day D sales and profit, day D+1 refund and profit', async () => {
      await workedExample();
      const days = await summary(D, D1);
      expect(days.map((d) => d.date)).toEqual([D, D1]);
      // D: A is 2 x 450 (cost 400) and B is 1 x 450 (cost 200): revenue 1350, cost 600.
      expect(days[0]).toMatchObject({
        salesSen: 1350, salesCount: 2, refundsSen: 0, refundsCount: 0, netSen: 1350,
        revenueSen: 1350, costSen: 600, profitSen: 750,
      });
      // D+1: sale C (900, cost 400) and a refund of one unit of A (450, cost 200): profit 500 - 250.
      expect(days[1]).toMatchObject({
        salesSen: 900, salesCount: 1, refundsSen: 450, refundsCount: 1, netSen: 450,
        revenueSen: 450, costSen: 200, profitSen: 250,
      });
    });

    it('counts a refund against the day it was made, per payment method', async () => {
      await workedExample();
      const [d, d1] = await summary(D, D1);
      expect(d!.byMethod).toEqual({
        cash: { salesSen: 900, refundsSen: 0 },
        duitnow: { salesSen: 0, refundsSen: 0 },
        tng: { salesSen: 0, refundsSen: 0 },
        card: { salesSen: 450, refundsSen: 0 },
        credit: { salesSen: 0, refundsSen: 0 },
      });
      expect(d1!.byMethod.cash).toEqual({ salesSen: 0, refundsSen: 450 });
      expect(d1!.byMethod.duitnow).toEqual({ salesSen: 900, refundsSen: 0 });
    });

    it('reports a day that has only a refund, with a negative profit', async () => {
      await seedSale(db, { id: 'A', at: noon(D) });
      await seedRefund(db, { id: 'R1', saleId: 'A', at: noon(D1), lines: [{ qty: 1, netSen: 450, costSen: 200 }] });
      const days = await summary(D1, D1);
      expect(days).toHaveLength(1);
      expect(days[0]).toMatchObject({ salesCount: 0, salesSen: 0, refundsSen: 450, netSen: -450, profitSen: -250 });
    });

    it('leaves out days with no activity, and days outside the range', async () => {
      await seedSale(db, { id: 'A', at: noon('2026-11-18') });
      await seedSale(db, { id: 'B', at: noon('2026-11-22') });
      expect(await summary('2026-11-19', '2026-11-21')).toEqual([]);
      expect((await summary('2026-11-18', '2026-11-22')).map((d) => d.date)).toEqual(['2026-11-18', '2026-11-22']);
    });

    it('puts 00:00 MYT on the new day and 23:59:59 MYT on the old one', async () => {
      await seedSale(db, { id: 'late', at: '2026-11-24T15:59:59Z' });
      await seedSale(db, { id: 'early', at: '2026-11-24T16:00:00Z' });
      const days = await summary('2026-11-24', '2026-11-25');
      expect(days.map((d) => [d.date, d.salesCount])).toEqual([['2026-11-24', 1], ['2026-11-25', 1]]);
    });

    it('puts a refund made at 00:00 MYT on the new day and one at 23:59:59 MYT on the old', async () => {
      await seedSale(db, { id: 'A', at: '2026-11-24T10:00:00Z' });
      await seedRefund(db, { id: 'R1', saleId: 'A', at: '2026-11-24T16:00:00Z', lines: [{ qty: 1, netSen: 450, costSen: 200 }] });
      await seedSale(db, { id: 'B', at: '2026-11-24T10:00:00Z' });
      await seedRefund(db, { id: 'R2', saleId: 'B', at: '2026-11-24T15:59:59Z', lines: [{ qty: 1, netSen: 450, costSen: 200 }] });
      const days = await summary('2026-11-24', '2026-11-25');
      expect(days.map((d) => [d.date, d.refundsCount])).toEqual([['2026-11-24', 1], ['2026-11-25', 1]]);
    });

    it('nets a same-day void to zero and keeps the sale in the count', async () => {
      await seedSale(db, { id: 'A', at: noon(D), status: 'voided' });
      await seedRefund(db, { id: 'V1', saleId: 'A', at: noon(D), isVoid: true, lines: [{ qty: 1, netSen: 450, costSen: 200 }] });
      const [d] = await summary(D, D);
      expect(d).toMatchObject({ salesSen: 450, salesCount: 1, refundsSen: 450, refundsCount: 1, netSen: 0, revenueSen: 0, costSen: 0, profitSen: 0 });
    });

    it('subtracts the refund shares of SST and rounding, and sums the discounts', async () => {
      await seedSale(db, {
        id: 'A', at: noon(D), lines: [{ netSen: 1000, sstSen: 80, costSen: 300 }], roundingSen: -3,
        promotionDiscountSen: 100, voucherDiscountSen: 50, manualDiscountSen: 25,
      });
      await seedSale(db, { id: 'B', at: noon(D), lines: [{ netSen: 450 }], promotionDiscountSen: 10, voucherDiscountSen: 20, manualDiscountSen: 30 });
      await seedRefund(db, { id: 'R1', saleId: 'A', at: noon(D), lines: [{ qty: 1, netSen: 1000, sstSen: 80, costSen: 300 }], roundingSen: -3 });
      const [d] = await summary(D, D);
      expect(d).toMatchObject({
        sstSen: 0, roundingSen: 0, promotionDiscountSen: 110, voucherDiscountSen: 70, manualDiscountSen: 55,
        // SST is not revenue: profit is line net minus cost only.
        revenueSen: 450, costSen: 200, profitSen: 250,
      });
      await seedSale(db, { id: 'C', at: noon(D1), lines: [{ netSen: 500, sstSen: 40 }], roundingSen: 2 });
      const [, d1] = await summary(D, D1);
      expect(d1).toMatchObject({ sstSen: 40, roundingSen: 2, salesSen: 542 });
    });

    it('accepts a range of 366 days and rejects a longer one', async () => {
      await expect(summary('2026-01-01', '2027-01-02')).resolves.toEqual([]); // 366 days apart
      await expect(summary('2026-01-01', '2027-01-03')).rejects.toThrow(/rejected: range too large/);
    });

    it('rejects a reversed or missing range', async () => {
      await expect(summary(D1, D)).rejects.toThrow(/rejected: bad range/);
      await expect(as(db, owner, (tx) => tx.query(`select bo_sales_summary(null, null)`))).rejects.toThrow(/rejected: bad range/);
    });

    it('is closed to a device and to anon', async () => {
      await expect(summary(D, D, t1)).rejects.toThrow(/rejected: not owner/);
      await expect(summary(D, D, null)).rejects.toThrow(/permission denied/);
    });
  });

  describe('bo_top_items', () => {
    it('orders by quantity, then net, then variant, and names the item as sold', async () => {
      await seedSale(db, { id: 'A', at: noon(D), lines: [
        { variantId: 'vx', itemName: 'Loaf', variantName: 'Whole', qty: 3, netSen: 1350 },
        { variantId: 'vy', itemName: 'Bun', variantName: 'Plain', qty: 5, netSen: 500 },
        { variantId: 'vz', itemName: 'Tart', variantName: 'Egg', qty: 3, netSen: 1500 },
        { variantId: 'vw', itemName: 'Cake', variantName: 'Slice', qty: 3, netSen: 1500 },
      ] });
      expect(await top(D, D)).toEqual([
        { variantId: 'vy', name: 'Bun Plain', qty: 5, netSen: 500 },
        { variantId: 'vw', name: 'Cake Slice', qty: 3, netSen: 1500 },
        { variantId: 'vz', name: 'Tart Egg', qty: 3, netSen: 1500 },
        { variantId: 'vx', name: 'Loaf Whole', qty: 3, netSen: 1350 },
      ]);
    });

    it('subtracts refunded units made in the range and drops items that reach zero', async () => {
      await seedSale(db, { id: 'A', at: noon(D), lines: [
        { variantId: 'vx', qty: 4, netSen: 1800 },
        { variantId: 'vy', itemName: 'Bun', variantName: 'Plain', qty: 2, netSen: 200 },
      ] });
      await seedRefund(db, { id: 'R1', saleId: 'A', at: noon(D1), lines: [
        { lineIndex: 0, qty: 3, netSen: 1350, costSen: 600 },
        { lineIndex: 1, qty: 2, netSen: 200, costSen: 400 },
      ] });
      expect(await top(D, D)).toEqual([
        { variantId: 'vx', name: 'Loaf Whole', qty: 4, netSen: 1800 },
        { variantId: 'vy', name: 'Bun Plain', qty: 2, netSen: 200 },
      ]);
      expect(await top(D, D1)).toEqual([{ variantId: 'vx', name: 'Loaf Whole', qty: 1, netSen: 450 }]);
    });

    it('honours the limit (default 5)', async () => {
      await seedSale(db, { id: 'A', at: noon(D), lines: Array.from({ length: 7 }, (_, i) => ({ variantId: `v${i}`, qty: i + 1, netSen: 100 })) });
      expect(await top(D, D)).toHaveLength(5);
      expect((await top(D, D, 2)).map((t) => t.variantId)).toEqual(['v6', 'v5']);
      await expect(top(D, D, 0)).rejects.toThrow(/rejected: bad limit/);
    });

    it('rejects a range over 366 days, and a device', async () => {
      await expect(top('2026-01-01', '2027-01-03')).rejects.toThrow(/rejected: range too large/);
      await expect(top(D, D, undefined, t1)).rejects.toThrow(/rejected: not owner/);
    });
  });

  it('pins search_path on both functions', async () => {
    const r = await db.query<{ proname: string; cfg: string[] | null }>(
      `select proname, proconfig as cfg from pg_proc where proname in ('bo_sales_summary', 'bo_top_items') order by proname`,
    );
    // (bo_sales_summary has a second overload with an outlet argument.)
    expect(r.rows.map((x) => x.proname)).toEqual(['bo_sales_summary', 'bo_sales_summary', 'bo_top_items']);
    for (const x of r.rows) expect(x.cfg).toContain('search_path=pg_catalog, public, pg_temp');
  });
});
