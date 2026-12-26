import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { loadSale, searchSales } from '../../../src/backoffice/services/sales';
import type { BoDeps } from '../../../src/backoffice/deps';
import { sharedServer } from '../../server/harness';
import { bootOwner } from '../helpers';
import { resetFixtureSeq, seedRefund, seedSale } from '../reportFixtures';

const noon = (d: string) => `${d}T04:00:00Z`; // 12:00 MYT
const PAGE = { limit: 50, offset: 0 };

describe('sales service', () => {
  let db: PGlite;
  let deps: BoDeps;
  let ownerStaff: string;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    resetFixtureSeq();
    ({ deps, staffId: ownerStaff } = await bootOwner(db));
    await db.exec(`update settings set business_name = 'Roti Kita', footer_message = 'Thank you'`);
  });

  const ids = async (f: Parameters<typeof searchSales>[1]) => (await searchSales(deps, f, PAGE)).rows.map((r) => r.id);

  describe('searchSales', () => {
    it('finds a sale by receipt fragment', async () => {
      await seedSale(db, { id: 'a', at: noon('2026-11-20'), receiptNo: 'T1-000101' });
      await seedSale(db, { id: 'b', at: noon('2026-11-20'), receiptNo: 'T1-000202' });
      expect(await ids({ text: '0202' })).toEqual(['b']);
      expect(await ids({ text: 't1-0001' })).toEqual(['a']);
    });

    it('finds a sale by voucher code', async () => {
      await seedSale(db, { id: 'a', at: noon('2026-11-20'), voucherCode: 'WELCOME10' });
      await seedSale(db, { id: 'b', at: noon('2026-11-20') });
      expect(await ids({ text: 'welcome' })).toEqual(['a']);
    });

    it('finds a sale by an item name on any line, case-insensitively, and only once', async () => {
      await seedSale(db, { id: 'a', at: noon('2026-11-20'), lines: [{ itemName: 'Loaf' }, { itemName: 'Croissant' }, { itemName: 'Croissant Mini' }] });
      await seedSale(db, { id: 'b', at: noon('2026-11-20'), lines: [{ itemName: 'Loaf' }] });
      expect(await ids({ text: 'croi' })).toEqual(['a']);
    });

    it('finds a sale by a variant name too', async () => {
      await seedSale(db, { id: 'a', at: noon('2026-11-20'), lines: [{ itemName: 'Cake', variantName: 'Chocolate 6"' }] });
      await seedSale(db, { id: 'b', at: noon('2026-11-20'), lines: [{ itemName: 'Cake', variantName: 'Vanilla 6"' }] });
      expect(await ids({ text: 'chocolate' })).toEqual(['a']);
    });

    it('asks the server once per page and reads no table in bulk', async () => {
      await seedSale(db, { id: 'a', at: noon('2026-11-20'), lines: [{ itemName: 'Croissant' }] });
      const base = deps.gw;
      const calls: string[] = [];
      const spy = {
        ...base,
        select: (t: string, q?: never) => (calls.push(`select ${t}`), base.select(t, q)),
        rpc: (n: string, a?: Record<string, unknown>) => (calls.push(`rpc ${n}`), base.rpc(n, a)),
      } as typeof base;
      await searchSales({ ...deps, gw: spy }, { text: 'croi', refundedOnly: true, from: '2026-11-01', to: '2026-11-30' }, PAGE);
      expect(calls).toEqual(['rpc bo_search_sales']);
    });

    it('filters by method and status', async () => {
      await seedSale(db, { id: 'a', at: noon('2026-11-20'), method: 'cash' });
      await seedSale(db, { id: 'b', at: noon('2026-11-20'), method: 'card' });
      await seedSale(db, { id: 'c', at: noon('2026-11-20'), method: 'card', status: 'voided' });
      expect((await ids({ method: 'card' })).sort()).toEqual(['b', 'c']);
      expect(await ids({ method: 'card', status: 'voided' })).toEqual(['c']);
      expect(await ids({ status: 'completed', method: 'cash' })).toEqual(['a']);
    });

    it('reads the review flags and filters to the flagged sales', async () => {
      await seedSale(db, { id: 'a', at: noon('2026-11-20') });
      await seedSale(db, { id: 'b', at: noon('2026-11-20') });
      await db.exec(`select set_config('app.sale_review', 'on', false); update sales set review_flags = '{qty_outside_limits}' where id = 'b'; select set_config('app.sale_review', 'off', false);`);
      expect(await ids({ status: 'flagged' })).toEqual(['b']);
      const rows = (await searchSales(deps, {}, PAGE)).rows;
      expect(Object.fromEntries(rows.map((r) => [r.id, r.reviewFlags]))).toEqual({ a: [], b: ['qty_outside_limits'] });
      expect((await loadSale(deps, 'b')).sale.reviewFlags).toEqual(['qty_outside_limits']);
    });

    it('combines text with the other filters', async () => {
      await seedSale(db, { id: 'a', at: noon('2026-11-20'), method: 'cash', lines: [{ itemName: 'Croissant' }] });
      await seedSale(db, { id: 'b', at: noon('2026-11-20'), method: 'card', lines: [{ itemName: 'Croissant' }] });
      expect(await ids({ text: 'croi', method: 'card' })).toEqual(['b']);
    });

    it('takes a MYT day range with a half-open upper bound', async () => {
      await seedSale(db, { id: 'before', at: '2026-11-19T15:59:59Z' }); // 23:59:59 MYT on the 19th
      await seedSale(db, { id: 'start', at: '2026-11-19T16:00:00Z' }); // 00:00 MYT on the 20th
      await seedSale(db, { id: 'late', at: '2026-11-21T15:59:59Z' }); // 23:59:59 MYT on the 21st
      await seedSale(db, { id: 'next', at: '2026-11-21T16:00:00Z' }); // 00:00 MYT on the 22nd
      expect((await ids({ from: '2026-11-20', to: '2026-11-21' })).sort()).toEqual(['late', 'start']);
      expect((await ids({ from: '2026-11-22' })).sort()).toEqual(['next']);
      expect((await ids({ to: '2026-11-19' })).sort()).toEqual(['before']);
    });

    it('matches % and _ in the text literally', async () => {
      await seedSale(db, { id: 'a', at: noon('2026-11-20'), lines: [{ itemName: '100% Wholemeal' }] });
      await seedSale(db, { id: 'b', at: noon('2026-11-20'), lines: [{ itemName: 'Loaf' }] });
      expect(await ids({ text: '%' })).toEqual(['a']);
      expect(await ids({ text: '_' })).toEqual([]);
    });

    it('pages 120 matching sales as 50, 50 and 20', async () => {
      for (let i = 0; i < 120; i += 1) {
        await seedSale(db, { id: `s${String(i).padStart(3, '0')}`, at: new Date(Date.parse('2026-11-20T01:00:00Z') + i * 60_000).toISOString() });
      }
      const p1 = await searchSales(deps, {}, { limit: 50, offset: 0 });
      const p2 = await searchSales(deps, {}, { limit: 50, offset: 50 });
      const p3 = await searchSales(deps, {}, { limit: 50, offset: 100 });
      expect([p1.rows.length, p2.rows.length, p3.rows.length]).toEqual([50, 50, 20]);
      expect([p1.hasMore, p2.hasMore, p3.hasMore]).toEqual([true, true, false]);
      // Newest first, and no sale appears on two pages.
      expect(p1.rows[0]!.id).toBe('s119');
      expect(new Set([...p1.rows, ...p2.rows, ...p3.rows].map((r) => r.id)).size).toBe(120);
    });

    it('pages a text search the same way', async () => {
      for (let i = 0; i < 120; i += 1) {
        await seedSale(db, { id: `s${i}`, at: new Date(Date.parse('2026-11-20T01:00:00Z') + i * 60_000).toISOString(), lines: [{ itemName: 'Croissant' }] });
      }
      const p3 = await searchSales(deps, { text: 'croi' }, { limit: 50, offset: 100 });
      expect(p3.rows).toHaveLength(20);
      expect(p3.hasMore).toBe(false);
      expect((await searchSales(deps, { text: 'croi' }, PAGE)).hasMore).toBe(true);
    });

    it('shows refundedSen on a refunded sale, and finds refunded sales only', async () => {
      await seedSale(db, { id: 'a', at: noon('2026-11-20'), lines: [{ qty: 2, netSen: 900 }] });
      await seedSale(db, { id: 'b', at: noon('2026-11-20') });
      await seedRefund(db, { id: 'r1', saleId: 'a', at: noon('2026-11-21'), lines: [{ qty: 1, netSen: 450, costSen: 200 }], approvedBy: ownerStaff });
      await seedRefund(db, { id: 'r2', saleId: 'a', at: noon('2026-11-21'), lines: [{ qty: 1, netSen: 450, costSen: 200 }], approvedBy: ownerStaff });
      const all = (await searchSales(deps, {}, PAGE)).rows;
      expect(all.find((r) => r.id === 'a')!.refundedSen).toBe(900);
      expect(all.find((r) => r.id === 'b')!.refundedSen).toBe(0);
      expect(await ids({ refundedOnly: true })).toEqual(['a']);
      expect(await ids({ refundedOnly: true, method: 'card' })).toEqual([]);
    });

    it('maps the summary', async () => {
      await seedSale(db, { id: 'a', at: noon('2026-11-20'), receiptNo: 'T1-000101', method: 'duitnow', voucherCode: 'V1' });
      const [r] = (await searchSales(deps, {}, PAGE)).rows;
      expect(r).toEqual({
        id: 'a', receiptNo: 'T1-000101', createdAt: '2026-11-20T04:00:00.000Z', businessDate: '2026-11-20',
        method: 'duitnow', status: 'completed', totalSen: 450, voucherCode: 'V1', source: 'counter', refundedSen: 0, paymentRef: null, reviewFlags: [], outletId: expect.any(String),
      });
    });
  });

  describe('loadSale', () => {
    it('returns the sale, its lines, its refunds with their lines and a receipt that totals the sale', async () => {
      await seedSale(db, { id: 'a', at: noon('2026-11-20'), receiptNo: 'T1-000101', lines: [{ qty: 2, netSen: 900, itemName: 'Croissant', variantName: 'Plain' }, { itemName: 'Loaf', variantName: 'Whole' }] });
      await seedRefund(db, { id: 'r1', saleId: 'a', at: noon('2026-11-21'), lines: [{ qty: 1, netSen: 450, costSen: 200 }], approvedBy: ownerStaff, reason: 'stale', method: 'cash' });
      const d = await loadSale(deps, 'a');
      expect(d.sale).toMatchObject({ id: 'a', receiptNo: 'T1-000101', totalSen: 1350, refundedSen: 450 });
      expect(d.lines.map((l) => [l.itemName, l.variantName, l.qty, l.netSen])).toEqual([['Croissant', 'Plain', 2, 900], ['Loaf', 'Whole', 1, 450]]);
      expect(d.refunds).toHaveLength(1);
      expect(d.refunds[0]).toMatchObject({ id: 'r1', totalSen: 450, reason: 'stale', method: 'cash', isVoid: false });
      expect(d.refunds[0]!.lines).toEqual([{ saleLineId: 'a-l0', name: 'Croissant Plain', qty: 1, netSen: 450 }]);
      const text = d.receipt.join('\n');
      expect(text).toContain('Roti Kita');
      expect(text).toContain('Receipt: T1-000101');
      expect(text).toContain('Thank you');
      expect(d.receipt.find((l) => l.startsWith('TOTAL'))).toMatch(/13\.50$/);
    });

    it('prints the sale total even with discounts and rounding', async () => {
      await seedSale(db, {
        id: 'a', at: noon('2026-11-20'), lines: [{ netSen: 903 }], promotionDiscountSen: 0, roundingSen: -3, totalSen: 900,
      });
      const d = await loadSale(deps, 'a');
      expect(d.sale.totalSen).toBe(900);
      expect(d.receipt.find((l) => l.startsWith('TOTAL'))).toMatch(/9\.00$/);
    });

    it('shows the service charge on the sale and on its own receipt line', async () => {
      await seedSale(db, { id: 'a', at: noon('2026-11-20'), totalSen: 495 });
      await db.query(`update sales set service_charge_sen = 45, total_before_rounding_sen = 495 where id = 'a'`);
      const d = await loadSale(deps, 'a');
      expect(d.sale.serviceChargeSen).toBe(45);
      expect(d.receipt.find((l) => l.startsWith('Service charge'))).toMatch(/0\.45$/);
    });

    it('rejects an unknown sale', async () => {
      await expect(loadSale(deps, 'nope')).rejects.toThrow('Sale not found');
    });
  });
});
