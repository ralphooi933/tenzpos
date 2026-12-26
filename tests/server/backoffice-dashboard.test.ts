import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { as, sharedServer } from './harness';
import { seedPushServer } from './fixtures';
import { resetFixtureSeq, seedRefund, seedSale } from '../backoffice/reportFixtures';

interface Bucket {
  billCount: number; billNettSen: number; itemCount: number; discountSen: number; sstSen: number;
  voidCount: number; refundsSen: number; refundCount: number; unpaidCount: number; unpaidSen: number;
}
interface Dash {
  totals: Bucket;
  byDay: Array<Bucket & { date: string }>;
  byHour: Array<Bucket & { hour: number }>;
  byMethod: Array<Bucket & { method: string }>;
  byItem: Array<{ variantId: string; name: string; qty: number; netSen: number }>;
  byCategory: Array<{ id: string; name: string; qty: number; netSen: number }>;
  byDiscount: Array<{ key: string; name: string; discountSen: number; count: number }>;
}

describe('bo_dashboard', () => {
  let db: PGlite;
  let owner: string;
  let t1: string;
  const server = sharedServer({ supabaseDefaults: true });
  beforeEach(async () => {
    db = server();
    resetFixtureSeq();
    ({ owner, t1 } = await seedPushServer(db));
  });

  const D = '2026-12-03';
  const at = (hhmm: string, d = D) => `${d}T${hhmm}:00+08:00`;

  const dash = async (from: string, to: string, tf = '00:00', tt = '23:59', user: string | null = owner): Promise<Dash> =>
    as(db, user, async (tx) =>
      (await tx.query<{ r: Dash }>(`select bo_dashboard($1::date, $2::date, $3, $4) as r`, [from, to, tf, tt])).rows[0]!.r,
    );

  it('totals completed sales, leaves voids out of the sums and counts them apart', async () => {
    await seedSale(db, { id: 'A', at: at('09:10'), lines: [{ qty: 2, netSen: 900, sstSen: 50 }], promotionDiscountSen: 100, method: 'cash' });
    await seedSale(db, { id: 'B', at: at('13:00'), lines: [{ qty: 1, netSen: 450 }], voucherDiscountSen: 20, manualDiscountSen: 30, method: 'card' });
    await seedSale(db, { id: 'V', at: at('13:05'), lines: [{ qty: 5, netSen: 2000 }], status: 'voided' });
    const r = await dash(D, D);
    expect(r.totals).toMatchObject({
      billCount: 2, billNettSen: 950 + 450, itemCount: 3, discountSen: 150, sstSen: 50, voidCount: 1, refundsSen: 0, unpaidCount: 0,
    });
    expect(r.byDay).toHaveLength(1);
    expect(r.byDay[0]).toMatchObject({ date: D, billCount: 2 });
    expect(r.byHour.map((h) => [h.hour, h.billCount])).toEqual([[9, 1], [13, 1]]);
    expect(r.byMethod.map((m) => [m.method, m.billNettSen])).toEqual([['card', 450], ['cash', 950]]);
    expect(r.byItem[0]).toMatchObject({ qty: 3, netSen: 1350 });
    expect(r.byDiscount.map((d) => [d.key, d.discountSen])).toEqual([['manual', 30], ['voucher', 20]].sort((a, b) => (b[1] as number) - (a[1] as number)));
  });

  it('counts partial refunds by refund date, not voids', async () => {
    await seedSale(db, { id: 'A', at: at('10:00', '2026-12-02'), lines: [{ qty: 2, netSen: 900 }] });
    await seedRefund(db, { id: 'R1', saleId: 'A', at: at('11:00'), lines: [{ qty: 1, netSen: 450, costSen: 200 }] });
    await seedRefund(db, { id: 'R2', saleId: 'A', at: at('11:30'), lines: [{ qty: 1, netSen: 450, costSen: 200 }], isVoid: true });
    const r = await dash(D, D);
    expect(r.totals).toMatchObject({ billCount: 0, refundsSen: 450, refundCount: 1 });
    const prev = await dash('2026-12-02', '2026-12-02');
    expect(prev.totals).toMatchObject({ billCount: 1, billNettSen: 900, refundsSen: 0 });
  });

  it('filters by MYT time of day, inclusive to the end of the minute', async () => {
    await seedSale(db, { id: 'A', at: at('08:59') });
    await seedSale(db, { id: 'B', at: at('09:00') });
    await seedSale(db, { id: 'C', at: at('12:00:59'.slice(0, 5)) });
    await seedSale(db, { id: 'D', at: '2026-12-03T12:00:59+08:00' });
    await seedSale(db, { id: 'E', at: at('12:01') });
    expect((await dash(D, D, '09:00', '12:00')).totals.billCount).toBe(3);
    expect((await dash(D, D, '00:00', '23:59')).totals.billCount).toBe(5);
    expect((await dash(D, D, '12:15', '23:59')).totals.billCount).toBe(0);
    await seedSale(db, { id: 'L', at: '2026-12-03T23:59:30+08:00' });
    expect((await dash(D, D, '23:45', '23:59')).totals.billCount).toBe(1);
  });

  it('counts unpaid pre-orders (open or ready, no sale) by booking day', async () => {
    const mk = (id: string, status: string, due: number, created: string, sale: string | null = null) =>
      db.query(
        `insert into preorders (id, device_id, customer_name, phone, pickup_at, status, lines, sale_id, version, created_at, updated_at, staff_id, frozen_lines, due_sen)
         values ($1, 'T1', 'Ann', '0', $2, $3, '[]'::jsonb, $4, 1, $5, $5, 'stf1', $6, $7)`,
        [id, '2026-12-10T04:00:00Z', status, sale, created, sale === null ? '[]' : null, sale === null ? due : null],
      );
    await mk('p1', 'open', 1200, at('10:00'));
    await mk('p2', 'ready', 800, at('10:30'));
    await mk('p3', 'cancelled', 999, at('10:40'));
    await mk('p4', 'open', 500, at('10:00', '2026-12-02'));
    const r = await dash(D, D);
    expect(r.totals).toMatchObject({ unpaidCount: 2, unpaidSen: 2000 });
  });

  it('breaks items down by category and discounts by promotion', async () => {
    await db.exec(`update categories set name = 'Bread' where id = 'c1'`);
    await seedSale(db, { id: 'A', at: at('09:00'), lines: [{ qty: 2, netSen: 900 }] });
    const r = await dash(D, D);
    expect(r.byCategory).toEqual([{ id: 'c1', name: 'Bread', qty: 2, netSen: 900 }]);
  });

  it('is empty-safe, rejects bad input, and is owner only', async () => {
    const r = await dash(D, D);
    expect(r.totals.billCount).toBe(0);
    expect(r.byDay).toEqual([]);
    await expect(dash(D, '2025-01-01')).rejects.toThrow(/rejected: bad range/);
    await expect(dash('2026-01-01', '2027-01-03')).rejects.toThrow(/rejected: range too large/);
    await expect(dash(D, D, '12:00', '09:00')).rejects.toThrow(/rejected: bad time window/);
    await expect(dash(D, D, '9:00', '10:00')).rejects.toThrow(/rejected: bad time window/);
    await expect(dash(D, D, '00:00', '23:59', t1)).rejects.toThrow(/rejected: not owner/);
    await expect(dash(D, D, '00:00', '23:59', null)).rejects.toThrow(/permission denied/);
  });

  describe('bo_sales_series', () => {
    type Row = { key: string; bills: number; sen: number; qty: number };
    const series = async (
      group: string, from = D, to = D, tf = '00:00', tt = '23:59', item: string | null = null, cat: string | null = null,
      user: string | null = owner,
    ): Promise<Row[]> =>
      as(db, user, async (tx) =>
        (await tx.query<{ r: Row[] }>(
          `select bo_sales_series($1::date, $2::date, $3, $4, $5, $6, $7) as r`, [from, to, tf, tt, group, item, cat],
        )).rows[0]!.r,
      );

    beforeEach(async () => {
      await db.exec(`
        insert into categories (id, name) values ('c2', 'Drinks');
        insert into items (id, name, category_id) values ('i2', 'Coffee', 'c2');
        insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen)
          values ('v2', 'C-1', 'i2', 'c2', 'Americano', 700, 200);
      `);
      await seedSale(db, { id: 'A', at: at('09:10', '2026-12-02'), lines: [{ qty: 2, netSen: 900 }, { qty: 1, netSen: 700, variantId: 'v2', itemName: 'Coffee', variantName: 'Americano' }] });
      await seedSale(db, { id: 'B', at: at('09:40'), lines: [{ qty: 1, netSen: 450 }] });
      await seedSale(db, { id: 'C', at: at('15:00'), lines: [{ qty: 3, netSen: 2100, variantId: 'v2', itemName: 'Coffee', variantName: 'Americano' }] });
      await seedSale(db, { id: 'V', at: at('15:05'), lines: [{ qty: 9, netSen: 9000, variantId: 'v2' }], status: 'voided' });
    });

    it('groups bills by day', async () => {
      expect(await series('day', '2026-12-02', D)).toEqual([
        { key: '2026-12-02', bills: 1, sen: 1600, qty: 3 },
        { key: D, bills: 2, sen: 2550, qty: 4 },
      ]);
    });

    it('groups bills by hour of day, summed over the range', async () => {
      expect(await series('hour', '2026-12-02', D)).toEqual([
        { key: '9', bills: 2, sen: 2050, qty: 4 },
        { key: '15', bills: 1, sen: 2100, qty: 3 },
      ]);
    });

    it('groups bills by day of week, Monday as 1', async () => {
      expect(await series('dow', '2026-12-02', D)).toEqual([
        { key: '3', bills: 1, sen: 1600, qty: 3 },
        { key: '4', bills: 2, sen: 2550, qty: 4 },
      ]);
    });

    it('follows the time-of-day window', async () => {
      expect(await series('day', '2026-12-02', D, '09:00', '09:30')).toEqual([{ key: '2026-12-02', bills: 1, sen: 1600, qty: 3 }]);
      expect(await series('hour', D, D, '10:00', '23:59')).toEqual([{ key: '15', bills: 1, sen: 2100, qty: 3 }]);
      expect(await series('dow', D, D, '16:00', '23:59')).toEqual([]);
    });

    it('shows one item by line, by day, hour or day of week', async () => {
      expect(await series('day', '2026-12-02', D, '00:00', '23:59', 'v2')).toEqual([
        { key: '2026-12-02', bills: 1, sen: 700, qty: 1 },
        { key: D, bills: 1, sen: 2100, qty: 3 },
      ]);
      expect(await series('hour', D, D, '00:00', '23:59', 'v2')).toEqual([{ key: '15', bills: 1, sen: 2100, qty: 3 }]);
      expect(await series('dow', '2026-12-02', D, '00:00', '23:59', 'v2')).toHaveLength(2);
    });

    it('shows one category, leaving voided sales out', async () => {
      expect(await series('day', '2026-12-02', D, '00:00', '23:59', null, 'c2')).toEqual([
        { key: '2026-12-02', bills: 1, sen: 700, qty: 1 },
        { key: D, bills: 1, sen: 2100, qty: 3 },
      ]);
      expect(await series('day', D, D, '00:00', '23:59', null, 'c1')).toEqual([{ key: D, bills: 1, sen: 450, qty: 1 }]);
      expect(await series('day', D, D, '00:00', '23:59', null, 'uncategorised')).toEqual([]);
    });

    it('takes refunds off by the refund date, as bo_dashboard does, without adding bills', async () => {
      // Sale A (2026-12-02, 1600) is partly refunded on D at 15:30: 1 coffee (700), then B's bun (450) at 09:50.
      await seedRefund(db, { id: 'R1', saleId: 'A', at: at('15:30'), lines: [{ qty: 1, netSen: 700, costSen: 200, lineIndex: 1 }] });
      await seedRefund(db, { id: 'R2', saleId: 'B', at: at('09:50'), lines: [{ qty: 1, netSen: 450, costSen: 100 }] });
      await seedRefund(db, { id: 'R3', saleId: 'B', at: at('09:55'), lines: [{ qty: 1, netSen: 450, costSen: 100 }], isVoid: true });
      expect(await series('day', '2026-12-02', D)).toEqual([
        { key: '2026-12-02', bills: 1, sen: 1600, qty: 3 },
        { key: D, bills: 2, sen: 2550 - 700 - 450, qty: 4 - 2 },
      ]);
      expect(await series('hour', D, D)).toEqual([
        { key: '9', bills: 1, sen: 0, qty: 0 },
        { key: '15', bills: 1, sen: 2100 - 700, qty: 3 - 1 },
      ]);
      // The refund of the 2 December sale is outside this one-day range of sales, but is still that day's refund.
      expect(await series('dow', D, D, '15:00', '16:00')).toEqual([{ key: '4', bills: 1, sen: 1400, qty: 2 }]);
      const k = (await dash(D, D)).totals;
      const total = (await series('day', D, D)).reduce((a, r) => a + r.sen, 0);
      expect(total).toBe(k.billNettSen - k.refundsSen);
    });

    it('leaves out the partial refund of a sale that was voided later, but still takes off a normal refund', async () => {
      // V is voided (its void refund covers the remainder); an earlier partial refund of V must not count twice.
      await seedRefund(db, { id: 'RV1', saleId: 'V', at: at('15:10'), lines: [{ qty: 1, netSen: 1000, costSen: 100 }] });
      await seedRefund(db, { id: 'RV2', saleId: 'V', at: at('15:20'), lines: [{ qty: 8, netSen: 8000, costSen: 800 }], isVoid: true });
      await seedRefund(db, { id: 'RC', saleId: 'C', at: at('15:30'), lines: [{ qty: 1, netSen: 700, costSen: 200 }] });
      const k = (await dash(D, D)).totals;
      expect(k).toMatchObject({ refundsSen: 700, refundCount: 1 });
      expect((await dash(D, D)).byHour.find((h) => h.hour === 15)).toMatchObject({ refundsSen: 700, refundCount: 1 });
      expect(await series('hour', D, D)).toEqual([
        { key: '9', bills: 1, sen: 450, qty: 1 },
        { key: '15', bills: 1, sen: 2100 - 700, qty: 3 - 1 },
      ]);
      const total = (await series('day', D, D)).reduce((a, r) => a + r.sen, 0);
      expect(total).toBe(k.billNettSen - k.refundsSen);
    });

    it('item and category views leave out refunded lines of a sale voided later, but take off a normal refund', async () => {
      await seedRefund(db, { id: 'RV1', saleId: 'V', at: at('15:10'), lines: [{ qty: 1, netSen: 1000, costSen: 100 }] });
      await seedRefund(db, { id: 'RV2', saleId: 'V', at: at('15:20'), lines: [{ qty: 8, netSen: 8000, costSen: 800 }], isVoid: true });
      await seedRefund(db, { id: 'RC', saleId: 'C', at: at('15:30'), lines: [{ qty: 1, netSen: 700, costSen: 200 }] });
      const want = [{ key: D, bills: 1, sen: 2100 - 700, qty: 3 - 1 }];
      expect(await series('day', D, D, '00:00', '23:59', 'v2')).toEqual(want);
      expect(await series('day', D, D, '00:00', '23:59', null, 'c2')).toEqual(want);
    });

    it('takes refunded lines off an item or category view, and shows a refund-only slot', async () => {
      await seedRefund(db, { id: 'R1', saleId: 'A', at: at('15:30'), lines: [{ qty: 1, netSen: 700, costSen: 200, lineIndex: 1 }] });
      await seedRefund(db, { id: 'R2', saleId: 'C', at: at('15:40'), lines: [{ qty: 1, netSen: 700, costSen: 200 }] });
      expect(await series('day', '2026-12-02', D, '00:00', '23:59', 'v2')).toEqual([
        { key: '2026-12-02', bills: 1, sen: 700, qty: 1 },
        { key: D, bills: 1, sen: 2100 - 700 - 700, qty: 3 - 2 },
      ]);
      expect(await series('hour', D, D, '00:00', '23:59', null, 'c2')).toEqual([{ key: '15', bills: 1, sen: 700, qty: 1 }]);
      expect(await series('day', D, D, '00:00', '23:59', null, 'c1')).toEqual([{ key: D, bills: 1, sen: 450, qty: 1 }]);
      // A refund on D of a 2 December line, with no sale that day for the item: a slot with no bills.
      await db.exec(`delete from refund_lines; delete from refunds;`);
      await seedRefund(db, { id: 'R4', saleId: 'A', at: at('08:00'), lines: [{ qty: 1, netSen: 700, costSen: 200, lineIndex: 1 }] });
      expect(await series('hour', D, D, '00:00', '09:00', 'v2')).toEqual([{ key: '8', bills: 0, sen: -700, qty: -1 }]);
    });

    it('rejects bad input and non-owners', async () => {
      await expect(series('week')).rejects.toThrow(/rejected: bad grouping/);
      await expect(series('day', D, D, '00:00', '23:59', 'v1', 'c1')).rejects.toThrow(/rejected: choose an item or a category/);
      await expect(series('day', D, '2025-01-01')).rejects.toThrow(/rejected: bad range/);
      await expect(series('day', D, D, '12:00', '09:00')).rejects.toThrow(/rejected: bad time window/);
      await expect(series('day', D, D, '00:00', '23:59', null, null, t1)).rejects.toThrow(/rejected: not owner/);
      await expect(series('day', D, D, '00:00', '23:59', null, null, null)).rejects.toThrow(/permission denied/);
    });
  });
});
