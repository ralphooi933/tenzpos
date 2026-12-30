import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addUser, as, DEFAULT_SHOP, sharedServer } from './harness';
import { seedPushServer } from './fixtures';
import { resetFixtureSeq, seedRefund, seedSale } from '../backoffice/reportFixtures';

interface Snap {
  date: string;
  generatedAt: string;
  business: { name: string; sstEnabled: boolean };
  summary: Record<string, unknown> & { byMethod: Record<string, { salesSen: number; refundsSen: number }> };
  topItems: Array<Record<string, unknown>>;
  manualDiscounts: Array<{ receiptNo: string; sen: number; reasons: string[] }>;
  preorders: { takenCount: number; takenSen: number; collectedCount: number; cancelledCount: number };
  shifts: Array<Record<string, unknown>>;
  openShift: boolean;
  stock: {
    wastage: Array<Record<string, unknown>>;
    markdowns: Array<Record<string, unknown>>;
    stockIns: Array<Record<string, unknown>>;
    low: Array<Record<string, unknown>>;
    negative: Array<Record<string, unknown>>;
  };
  devices: Array<Record<string, unknown>>;
  detail: {
    saleLines: Array<Record<string, unknown>>;
    payments: Array<Record<string, unknown>>;
    stockMovements: Array<Record<string, unknown>>;
  };
}
interface Claim { claimed: boolean; version: number | null; attempts: number | null; reason: string }

describe('daily report SQL', () => {
  let db: PGlite;
  let owner: string;
  const server = sharedServer({ supabaseDefaults: true });
  beforeEach(async () => {
    db = server();
    resetFixtureSeq();
    ({ owner } = await seedPushServer(db));
  });

  const D = '2026-11-20';
  const D1 = '2026-11-21';
  const noon = (d: string) => `${d}T04:00:00Z`; // 12:00 MYT

  const snapshot = async (d: string, now = '2026-11-20T14:00:00Z'): Promise<Snap> =>
    (await db.query<{ r: Snap }>(`select report_snapshot('${DEFAULT_SHOP}'::uuid, $1::date, $2::timestamptz) as r`, [d, now])).rows[0]!.r;
  const claim = async (d: string, kind: string, hash: string | null = null, allowNew = true, now = '2026-11-21T14:00:00Z'): Promise<Claim> =>
    (await db.query<{ r: Claim }>(`select report_claim('${DEFAULT_SHOP}'::uuid, $1::date, $2, $3, $4, $5::timestamptz) as r`, [d, kind, hash, allowNew, now])).rows[0]!.r;
  const finish = (d: string, v: number, status: string, hash: string | null = 'h1', error: string | null = null) =>
    db.query(`select report_finish('${DEFAULT_SHOP}'::uuid, $1::date, $2, $3, $4, $5::jsonb, $6, $7::text[])`, [d, v, status, error, '{"id":"e1"}', hash, []]);

  describe('report_snapshot', () => {
    it('report_snapshot matches bo_sales_summary', async () => {
      await seedSale(db, { id: 'E', at: noon('2026-11-19'), lines: [{ qty: 1, netSen: 450 }] });
      await seedSale(db, { id: 'A', at: noon(D), lines: [{ qty: 2, netSen: 900, costSen: 200 }], method: 'cash' });
      await seedSale(db, { id: 'B', at: noon(D), lines: [{ qty: 1, netSen: 450, costSen: 200, itemName: 'Bun', variantName: 'Red', variantId: 'v1c' }], method: 'tng' });
      await seedRefund(db, { id: 'R1', saleId: 'E', at: noon(D), lines: [{ qty: 1, netSen: 450, costSen: 200 }] });
      await db.exec(`insert into stock_movements (id, device_id, variant_id, type, qty, unit_cost_sen, created_at, staff_id, reason)
        values ('w1', 'T1', 'v1', 'disposal', -2, 200, '${noon(D)}', 'stf1', 'burnt')`);
      const snap = await snapshot(D);
      const bo = await as(db, owner, async (tx) => ({
        s: (await tx.query<{ r: unknown[] }>(`select bo_sales_summary($1::date, $1::date) as r`, [D])).rows[0]!.r,
        t: (await tx.query<{ r: unknown[] }>(`select bo_top_items($1::date, $1::date, 5) as r`, [D])).rows[0]!.r,
      }));
      expect(snap.summary).toEqual(bo.s[0]);
      // The back office shows "Item Variant"; the report writes "Item - Variant" like the stock lines.
      expect(snap.topItems).toEqual((bo.t as Array<{ name: string }>).map((t) => ({ ...t, name: t.name.replace(/^(\S+) /, '$1 - ') })));
      expect(snap.topItems.map((t) => t.name)).toEqual(['Loaf - Whole', 'Bun - Red']);
      expect(snap.business.sstEnabled).toBe(false);
      expect(snap.summary).toMatchObject({ salesSen: 1350, salesCount: 2, refundsSen: 450, netSen: 900 });
      expect(snap.date).toBe(D);
      expect(snap.generatedAt).toBe('2026-11-20T14:00:00.000Z');
    });

    it('midnight boundary', async () => {
      await seedSale(db, { id: 'late', at: '2026-11-24T15:59:59Z' }); // 23:59:59 MYT on the 24th
      await seedSale(db, { id: 'early', at: '2026-11-24T16:00:00Z' }); // 00:00:00 MYT on the 25th
      await seedRefund(db, { id: 'R1', saleId: 'late', at: '2026-11-25T04:00:00Z', lines: [{ qty: 1, netSen: 450, costSen: 200 }] });
      const d24 = await snapshot('2026-11-24');
      const d25 = await snapshot('2026-11-25');
      expect(d24.summary).toMatchObject({ salesCount: 1, refundsSen: 0, refundsCount: 0 });
      expect(d25.summary).toMatchObject({ salesCount: 1, refundsSen: 450, refundsCount: 1 });
      expect(d24.detail.saleLines.map((l) => [l.kind, l.date, l.time])).toEqual([['sale', '2026-11-24', '23:59:59']]);
      expect(d25.detail.saleLines.map((l) => [l.kind, l.date, l.time])).toEqual([
        ['sale', '2026-11-25', '00:00:00'],
        ['refund', '2026-11-25', '12:00:00'],
      ]);
      expect(d25.detail.saleLines[1]).toMatchObject({ qty: -1, netSen: -450 });
    });

    it('empty day', async () => {
      await db.exec(`insert into settings (id, business_name) values ('settings', 'Test Bakery')`);
      const s = await snapshot(D);
      expect(s.business).toEqual({ name: 'Test Bakery', sstEnabled: false });
      expect(s.summary).toEqual({
        date: D, salesSen: 0, salesCount: 0, refundsSen: 0, refundsCount: 0, netSen: 0, revenueSen: 0, costSen: 0,
        profitSen: 0, sstSen: 0, serviceChargeSen: 0, roundingSen: 0, promotionDiscountSen: 0, voucherDiscountSen: 0, manualDiscountSen: 0,
        byMethod: {
          cash: { salesSen: 0, refundsSen: 0 }, duitnow: { salesSen: 0, refundsSen: 0 },
          tng: { salesSen: 0, refundsSen: 0 }, card: { salesSen: 0, refundsSen: 0 },
        },
      });
      expect(s.topItems).toEqual([]);
      expect(s.manualDiscounts).toEqual([]);
      expect(s.preorders).toEqual({ takenCount: 0, takenSen: 0, collectedCount: 0, cancelledCount: 0 });
      expect(s.shifts).toEqual([]);
      expect(s.openShift).toBe(false);
      expect(s.stock).toMatchObject({ wastage: [], markdowns: [], stockIns: [], negative: [] });
      expect(s.devices).toEqual([]);
      expect(s.detail).toEqual({ saleLines: [], payments: [], stockMovements: [] });
    });

    it('says whether SST is switched on', async () => {
      await db.exec(`insert into settings (id, business_name, sst_enabled, sst_rate_bp) values ('settings', 'Test Bakery', true, 800)`);
      expect((await snapshot(D)).business).toEqual({ name: 'Test Bakery', sstEnabled: true });
    });

    it('has a business name even with no settings row', async () => {
      expect((await snapshot(D)).business).toEqual({ name: '', sstEnabled: false });
    });

    it('sections', async () => {
      await db.exec(`
        insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, low_stock_threshold)
          values ('v2', 'LOAF-2', 'i1', 'c1', 'Half', 250, 120, 5);
        insert into shifts (id, device_id, opened_at, opened_by, opening_float_sen)
          values ('sh1', 'T1', '2026-11-20T01:00:00Z', 'stf1', 10000);
        insert into cash_movements (id, device_id, shift_id, kind, sen, reason, staff_id, created_at)
          values ('cm1', 'T1', 'sh1', 'cash_in', 500, 'float top up', 'stf1', '${noon(D)}'),
                 ('cm2', 'T1', 'sh1', 'cash_out', 200, 'milk', 'stf1', '${noon(D)}');
        insert into device_status values ('T1', '2026-11-20T13:30:00Z', 3, 1, null);`);
      await seedSale(db, { id: 'A', at: noon(D), manualDiscountSen: 100, receiptNo: 'T1-000777' });
      await db.query(`update sales set manual_discount_reasons = array['staff treat', 'damaged box'] where id = 'A'`);
      await seedSale(db, { id: 'PO', at: noon('2026-11-19'), source: 'preorder', totalSen: 3000, lines: [{ netSen: 3000 }] });
      const po = (id: string, status: string, created: string, updated: string) =>
        db.query(
          `insert into preorders (id, device_id, customer_name, phone, pickup_at, status, lines, sale_id, version, created_at, updated_at, staff_id)
           values ($1, 'T1', 'C', '0', $2, $3, '[]', $4, 1, $5, $6, 'stf1')`,
          [id, noon(D), status, id === 'p1' ? 'PO' : 'A', created, updated],
        );
      await po('p1', 'collected', noon(D), noon(D)); // taken on D, collected on D
      await po('p2', 'cancelled', noon('2026-11-19'), noon(D)); // cancelled on D
      await db.exec(`insert into stock_movements (id, device_id, variant_id, type, qty, unit_cost_sen, created_at, staff_id, ref_id, supplier_name, reason) values
        ('m1', 'T1', 'v1', 'preorder_collect', -1, 200, '${noon(D)}', 'stf1', 'p1', null, null),
        ('m2', 'T1', 'v1', 'supplier_in', 20, 150, '${noon(D)}', 'stf1', null, 'Flour Co', null),
        ('m3', 'T1', 'v1', 'disposal', -3, 200, '${noon(D)}', 'stf1', null, null, 'dropped'),
        ('m4', 'T1', 'v1', 'markdown_out', -2, 200, '${noon(D)}', 'stf1', null, null, null),
        ('m5', 'T1', 'v1', 'baked_in', 10, 190, '${noon(D)}', 'stf1', null, null, null),
        ('m6', 'T1', 'v2', 'sale', -4, 120, '${noon(D)}', 'stf1', null, null, null),
        ('m7', 'T1', 'v2', 'disposal', -1, null, '${noon(D1)}', 'stf1', null, null, null)`);
      await db.query(`update variants set active = false where id = 'v1c'`);

      const s = await snapshot(D);
      expect(s.manualDiscounts).toEqual([{ receiptNo: 'T1-000777', sen: 100, reasons: ['staff treat', 'damaged box'] }]);
      expect(s.preorders).toEqual({ takenCount: 1, takenSen: 3000, collectedCount: 1, cancelledCount: 1 });
      expect(s.openShift).toBe(true);
      expect(s.shifts).toEqual([
        { id: 'sh1', openedAt: '2026-11-20T01:00:00.000Z', closedAt: null, openedBy: 'Staff', deviceId: 'T1', openingFloatSen: 10000,
          cashInSen: 500, cashOutSen: 200, expectedCashSen: null, countedCashSen: null },
      ]);
      expect(s.stock.wastage).toEqual([{ item: 'Loaf - Whole', qty: 3, costSen: 600, reason: 'dropped' }]);
      expect(s.stock.markdowns).toEqual([{ item: 'Loaf - Whole', qty: 2 }]);
      expect(s.stock.stockIns).toEqual([
        { item: 'Loaf - Whole', type: 'supplier_in', qty: 20, costSen: 3000 },
        { item: 'Loaf - Whole', type: 'baked_in', qty: 10, costSen: 1900 },
      ]);
      // v1 is on hand 24 (above its 0 threshold); v2 is on hand -5 (negative, so not "low").
      expect(s.stock.negative).toEqual([{ item: 'Loaf - Half', onHand: -5 }]);
      expect(s.stock.low).toEqual([]);
      expect(s.devices).toEqual([{ deviceId: 'T1', reportedAt: '2026-11-20T13:30:00.000Z', pendingActions: 3, problems: 1 }]);
      expect(s.detail.stockMovements).toHaveLength(6);
      expect(s.detail.stockMovements[0]).toMatchObject({ id: 'm1', date: D, time: '12:00:00', type: 'preorder_collect', qty: -1 });
      expect(s.detail.payments.map((p) => [p.kind, p.id])).toEqual([['sale', 'A']]);
    });

    it('reports a low-stock variant and leaves out inactive ones', async () => {
      await db.exec(`
        update variants set low_stock_threshold = 5 where id = 'v1';
        insert into stock_movements (id, device_id, variant_id, type, qty, created_at, staff_id)
          values ('m1', 'T1', 'v1', 'supplier_in', 3, '${noon(D)}', 'stf1');`);
      expect((await snapshot(D)).stock.low).toContainEqual({ item: 'Loaf - Whole', available: 3, threshold: 5 });
      await db.exec(`update variants set active = false where id = 'v1'`);
      expect((await snapshot(D)).stock.low).not.toContainEqual(expect.objectContaining({ item: 'Loaf - Whole' }));
    });

    it('lists a shift that closed that day, and a payment per sale and per refund', async () => {
      await db.exec(`
        insert into shifts (id, device_id, opened_at, opened_by, opening_float_sen, closed_at, closed_by, counted_cash_sen, expected_cash_sen)
          values ('old', 'T1', '2026-11-19T01:00:00Z', 'stf1', 5000, '2026-11-20T02:00:00Z', 'stf1', 10000, 9500);`);
      await seedSale(db, { id: 'A', at: noon(D), method: 'duitnow' });
      await seedRefund(db, { id: 'R1', saleId: 'A', at: '2026-11-20T06:00:00Z', method: 'cash', lines: [{ qty: 1, netSen: 450, costSen: 200 }] });
      const s = await snapshot(D);
      expect(s.openShift).toBe(false);
      expect(s.shifts).toMatchObject([{ id: 'old', countedCashSen: 10000, expectedCashSen: 9500 }]);
      expect(s.detail.payments).toMatchObject([
        { kind: 'sale', method: 'duitnow', totalSen: 450 },
        { kind: 'refund', method: 'cash', totalSen: -450 },
      ]);
    });

    it('describes the day only: a shift opened after it is left out, one closed after it is still open at its end', async () => {
      await db.exec(`
        insert into shifts (id, device_id, opened_at, opened_by, opening_float_sen, closed_at, closed_by, counted_cash_sen, expected_cash_sen)
          values ('spans', 'T1', '2026-11-20T01:00:00Z', 'stf1', 10000, '2026-11-20T17:30:00Z', 'stf1', 11000, 10500);
        insert into shifts (id, device_id, opened_at, opened_by, opening_float_sen)
          values ('late', 'T1', '2026-11-20T17:00:00Z', 'stf1', 5000);`); // 01:00 MYT on the 21st
      const d0 = await snapshot(D);
      expect(d0.openShift).toBe(true);
      expect(d0.shifts).toMatchObject([{ id: 'spans', closedAt: null, expectedCashSen: null, countedCashSen: null }]);
      const d1 = await snapshot(D1);
      expect(d1.openShift).toBe(true);
      expect(d1.shifts).toMatchObject([
        { id: 'spans', closedAt: '2026-11-20T17:30:00.000Z', expectedCashSen: 10500, countedCashSen: 11000 },
        { id: 'late', closedAt: null },
      ]);
    });

    it('lists only shifts that overlap the day; an overnight shift carries all its own cash movements up to the end of the day', async () => {
      await db.exec(`
        insert into shifts (id, device_id, opened_at, opened_by, opening_float_sen, closed_at, closed_by, counted_cash_sen, expected_cash_sen)
          values ('ancient', 'T1', '2026-11-10T01:00:00Z', 'stf1', 5000, '2026-11-10T10:00:00Z', 'stf1', 5000, 5000),
                 ('overnight', 'T1', '2026-11-19T14:00:00Z', 'stf1', 10000, '2026-11-19T18:00:00Z', 'stf1', 12000, 12000);
        insert into cash_movements (id, device_id, shift_id, kind, sen, reason, staff_id, created_at)
          values ('c-old', 'T1', 'ancient', 'cash_in', 999, 'old', 'stf1', '2026-11-10T02:00:00Z'),
                 ('c-before', 'T1', 'overnight', 'cash_in', 700, 'evening top up', 'stf1', '2026-11-19T15:00:00Z'),
                 ('c-in-day', 'T1', 'overnight', 'cash_out', 300, 'milk', 'stf1', '2026-11-19T17:00:00Z'),
                 ('c-after', 'T1', 'overnight', 'cash_in', 50, 'after the day', 'stf1', '2026-11-20T17:00:00Z');`);
      const s = await snapshot(D);
      // 'ancient' closed 10 days earlier and is not listed; 'overnight' (22:00 on the 19th to 02:00 on the 20th) is.
      expect(s.shifts.map((x) => x.id)).toEqual(['overnight']);
      // The shift's own movements count in full up to the end of the day, even those from the evening before.
      expect(s.shifts[0]).toMatchObject({ cashInSen: 700, cashOutSen: 300, expectedCashSen: 12000, countedCashSen: 12000 });
    });

    it('openShift is false for a day when the only open shift opened later', async () => {
      await db.exec(`insert into shifts (id, device_id, opened_at, opened_by, opening_float_sen)
        values ('late', 'T1', '2026-11-20T17:00:00Z', 'stf1', 5000)`);
      const s = await snapshot(D);
      expect(s.openShift).toBe(false);
      expect(s.shifts).toEqual([]);
    });

    it('is deterministic for the same data', async () => {
      await seedSale(db, { id: 'A', at: noon(D) });
      await seedSale(db, { id: 'B', at: noon(D), lines: [{}, { itemName: 'Bun' }] });
      expect(await snapshot(D)).toEqual(await snapshot(D));
    });
  });

  describe('report_claim', () => {
    it('gives one scheduled claim then "in progress", then "already sent" after finish', async () => {
      expect(await claim(D, 'scheduled')).toEqual({ claimed: true, version: 1, attempts: 1, reason: 'claimed' });
      expect(await claim(D, 'scheduled')).toMatchObject({ claimed: false, reason: 'in progress' });
      await finish(D, 1, 'sent');
      expect(await claim(D, 'scheduled')).toMatchObject({ claimed: false, reason: 'already sent' });
    });

    it('counts an incomplete delivery as sent', async () => {
      await claim(D, 'scheduled');
      await finish(D, 1, 'incomplete');
      expect(await claim(D, 'scheduled')).toMatchObject({ claimed: false, reason: 'already sent' });
    });

    it('lets exactly one of two overlapping claims win', async () => {
      const r = await Promise.all([claim(D, 'scheduled'), claim(D, 'scheduled')]);
      expect(r.filter((x) => x.claimed)).toHaveLength(1);
      expect(r.filter((x) => !x.claimed)[0]!.reason).toBe('in progress');
    });

    it('reclaims a failed row with the same version and attempts + 1, then gives up at 5', async () => {
      await claim(D, 'scheduled');
      for (let attempt = 1; attempt < 5; attempt++) {
        await finish(D, 1, 'failed', null, 'boom');
        expect(await claim(D, 'scheduled')).toEqual({ claimed: true, version: 1, attempts: attempt + 1, reason: 'claimed' });
      }
      await finish(D, 1, 'failed', null, 'boom');
      expect(await claim(D, 'scheduled')).toEqual({ claimed: false, version: null, attempts: null, reason: 'gave up' });
    });

    it('reclaims a sending row older than 10 minutes, not a younger one', async () => {
      await claim(D, 'scheduled', null, true, '2026-11-21T14:00:00Z');
      expect(await claim(D, 'scheduled', null, true, '2026-11-21T14:09:59Z')).toMatchObject({ claimed: false, reason: 'in progress' });
      expect(await claim(D, 'scheduled', null, true, '2026-11-21T14:11:00Z')).toEqual({ claimed: true, version: 1, attempts: 2, reason: 'claimed' });
    });

    it('gives up on a stale sending row at attempts 5', async () => {
      await claim(D, 'scheduled', null, true, '2026-11-21T14:00:00Z');
      await db.query(`update report_runs set attempts = 5`);
      expect(await claim(D, 'scheduled', null, true, '2026-11-21T15:00:00Z')).toMatchObject({ claimed: false, reason: 'gave up' });
    });

    it('does not start a new day when p_allow_new is false', async () => {
      expect(await claim(D, 'scheduled', null, false)).toEqual({ claimed: false, version: null, attempts: null, reason: 'not due' });
      expect((await db.query(`select 1 from report_runs`)).rows).toHaveLength(0);
    });

    it('still retries a failed row when p_allow_new is false', async () => {
      await claim(D, 'scheduled');
      await finish(D, 1, 'failed', null, 'boom');
      expect(await claim(D, 'scheduled', null, false)).toMatchObject({ claimed: true, version: 1, attempts: 2 });
    });

    it('claims an updated version only for a changed hash, up to version 4', async () => {
      await claim(D, 'scheduled');
      await finish(D, 1, 'sent', 'h1');
      expect(await claim(D, 'updated', 'h1')).toMatchObject({ claimed: false, reason: 'unchanged' });
      expect(await claim(D, 'updated', 'h2')).toEqual({ claimed: true, version: 2, attempts: 1, reason: 'claimed' });
      expect(await claim(D, 'updated', 'h3')).toMatchObject({ claimed: false, reason: 'in progress' });
      await finish(D, 2, 'sent', 'h2');
      expect(await claim(D, 'updated', 'h2')).toMatchObject({ claimed: false, reason: 'unchanged' });
      expect(await claim(D, 'updated', 'h3')).toMatchObject({ claimed: true, version: 3 });
      await finish(D, 3, 'sent', 'h3');
      expect(await claim(D, 'updated', 'h4')).toMatchObject({ claimed: true, version: 4 });
      await finish(D, 4, 'sent', 'h4');
      expect(await claim(D, 'updated', 'h5')).toMatchObject({ claimed: false, reason: 'version cap' });
    });

    it('does not claim an update when nothing was delivered or the hash is missing', async () => {
      expect(await claim(D, 'updated', 'h1')).toMatchObject({ claimed: false, reason: 'unchanged' });
      await claim(D, 'scheduled');
      await finish(D, 1, 'failed', 'h1', 'boom');
      expect(await claim(D, 'updated', 'h2')).toMatchObject({ claimed: false, reason: 'unchanged' });
      await finish(D, 1, 'failed', 'h1', 'boom').catch(() => undefined);
      await db.query(`update report_runs set status = 'sent'`);
      expect(await claim(D, 'updated', null)).toMatchObject({ claimed: false, reason: 'unchanged' });
    });

    it('lets a resend make a new version each time, but not while one is sending', async () => {
      await claim(D, 'scheduled');
      await finish(D, 1, 'sent');
      expect(await claim(D, 'resend')).toMatchObject({ claimed: true, version: 2 });
      expect(await claim(D, 'resend')).toMatchObject({ claimed: false, reason: 'in progress' });
      await finish(D, 2, 'sent');
      expect(await claim(D, 'resend')).toMatchObject({ claimed: true, version: 3 });
      // v3 went silent: a later resend finishes that version instead of stacking a fourth
      expect(await claim(D, 'resend', null, true, '2026-11-21T14:20:00Z')).toMatchObject({ claimed: true, version: 3, attempts: 2 });
      await finish(D, 3, 'sent');
      expect(await claim(D, 'resend')).toMatchObject({ claimed: true, version: 4 });
      await finish(D, 4, 'sent');
      expect(await claim(D, 'resend')).toMatchObject({ claimed: false, reason: 'version cap' });
    });

    it('reclaims a failed updated row with the same version, and a silent one after 10 minutes, then gives up at 5', async () => {
      await claim(D, 'scheduled');
      await finish(D, 1, 'sent', 'h1');
      expect(await claim(D, 'updated', 'h2')).toMatchObject({ claimed: true, version: 2, attempts: 1 });
      await finish(D, 2, 'failed', null, 'boom');
      expect(await claim(D, 'updated', 'h2')).toEqual({ claimed: true, version: 2, attempts: 2, reason: 'claimed' });
      // silent: still inside the stale window, then past it
      expect(await claim(D, 'updated', 'h2', true, '2026-11-21T14:05:00Z')).toMatchObject({ claimed: false, reason: 'in progress' });
      expect(await claim(D, 'updated', 'h2', true, '2026-11-21T14:20:00Z')).toMatchObject({ claimed: true, version: 2, attempts: 3 });
      await finish(D, 2, 'failed', null, 'boom');
      expect(await claim(D, 'updated', 'h2')).toMatchObject({ claimed: true, version: 2, attempts: 4 });
      await finish(D, 2, 'failed', null, 'boom');
      expect(await claim(D, 'updated', 'h2')).toMatchObject({ claimed: true, version: 2, attempts: 5 });
      await finish(D, 2, 'failed', null, 'boom');
      expect(await claim(D, 'updated', 'h2')).toEqual({ claimed: false, version: null, attempts: null, reason: 'gave up' });
      expect((await db.query(`select version from report_runs`)).rows).toHaveLength(2);
    });

    it('a resend picks up a failed or silent row of the day instead of stacking a new version, even past 5 attempts', async () => {
      await claim(D, 'scheduled');
      await finish(D, 1, 'sent');
      expect(await claim(D, 'resend')).toMatchObject({ claimed: true, version: 2 });
      await finish(D, 2, 'failed', null, 'boom');
      expect(await claim(D, 'resend')).toEqual({ claimed: true, version: 2, attempts: 2, reason: 'claimed' });
      expect(await claim(D, 'resend', null, true, '2026-11-21T14:30:00Z')).toMatchObject({ claimed: true, version: 2, attempts: 3 });
      await db.query(`update report_runs set attempts = 9, status = 'failed' where version = 2`);
      expect(await claim(D, 'resend')).toMatchObject({ claimed: true, version: 2, attempts: 10 });
      expect((await db.query(`select version from report_runs`)).rows).toHaveLength(2);
    });

    it('keeps days apart', async () => {
      await claim(D, 'scheduled');
      await finish(D, 1, 'sent');
      expect(await claim(D1, 'scheduled')).toMatchObject({ claimed: true, version: 1 });
    });

    it('rejects an unknown kind', async () => {
      await expect(claim(D, 'bogus')).rejects.toThrow(/rejected: bad kind/);
    });
  });

  describe('report_finish', () => {
    it('records the outcome, cuts the error to 500 characters and sets finished_at', async () => {
      await claim(D, 'scheduled');
      await db.query(`select report_finish('${DEFAULT_SHOP}'::uuid, $1::date, 1, 'failed', $2, null, null, array['w1']::text[])`, [D, 'x'.repeat(900)]);
      const r = (await db.query<{ status: string; error: string; finished_at: string | null; warnings: string[] }>(
        `select status, error, finished_at, warnings from report_runs`,
      )).rows[0]!;
      expect(r.status).toBe('failed');
      expect(r.error).toHaveLength(500);
      expect(r.finished_at).not.toBeNull();
      expect(r.warnings).toEqual(['w1']);
    });

    it('stores hash, response and warnings on success', async () => {
      await claim(D, 'scheduled');
      await db.query(`select report_finish('${DEFAULT_SHOP}'::uuid, $1::date, 1, 'incomplete', null, '{"id":"e1"}'::jsonb, 'abc', array['open shift']::text[])`, [D]);
      expect((await db.query(`select status, data_hash, provider_response, warnings from report_runs`)).rows[0]).toEqual({
        status: 'incomplete', data_hash: 'abc', provider_response: { id: 'e1' }, warnings: ['open shift'],
      });
    });

    it('only finishes a sending row, and only to a known status', async () => {
      await claim(D, 'scheduled');
      await expect(finish(D, 1, 'sending')).rejects.toThrow(/rejected: bad status/);
      await finish(D, 1, 'sent');
      await expect(finish(D, 1, 'failed')).rejects.toThrow(/rejected: not sending/);
      await expect(finish(D, 7, 'sent')).rejects.toThrow(/rejected: not sending/);
    });
  });

  describe('grants', () => {
    it('keeps the report functions from anon and authenticated, and gives service_role the three', async () => {
      const can = async (role: string, sig: string) =>
        (await db.query<{ ok: boolean }>(`select has_function_privilege($1, $2, 'execute') as ok`, [role, sig])).rows[0]!.ok;
      const all = [
        'report_claim(uuid, date, text, text, boolean, timestamptz)',
        'report_finish(uuid, date, integer, text, text, jsonb, text, text[])',
        'report_snapshot(uuid, date, timestamptz)',
        'sales_summary_core(uuid, date, date)',
        'top_items_core(uuid, date, date, integer)',
      ];
      for (const sig of all) {
        expect(await can('anon', sig), `anon ${sig}`).toBe(false);
        expect(await can('authenticated', sig), `authenticated ${sig}`).toBe(false);
        expect(await can('public', sig), `public ${sig}`).toBe(false);
      }
      for (const sig of all.slice(0, 3)) expect(await can('service_role', sig), `service_role ${sig}`).toBe(true);
    });

    it('lets the owner read report_runs, hides it from a tablet and anon, and gives authenticated no writes', async () => {
      const device = await addUser(db, 'device', 'T9');
      await claim(D, 'scheduled');
      expect((await as(db, owner, (tx) => tx.query(`select 1 from report_runs`))).rows).toHaveLength(1);
      expect((await as(db, device, (tx) => tx.query(`select 1 from report_runs`))).rows).toHaveLength(0);
      await expect(as(db, null, (tx) => tx.query(`select 1 from report_runs`))).rejects.toThrow(/permission denied/);
      const has = async (priv: string) =>
        (await db.query<{ ok: boolean }>(`select has_table_privilege('authenticated', 'public.report_runs', $1) as ok`, [priv])).rows[0]!.ok;
      expect(await has('select')).toBe(true);
      for (const priv of ['insert', 'update', 'delete']) expect(await has(priv), priv).toBe(false);
      await expect(as(db, owner, (tx) => tx.query(`update report_runs set attempts = 9`))).rejects.toThrow(/permission denied/);
    });
  });
});
