import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { openDemoServer } from '../../../src/backoffice/demo/boot';
import { DEMO_OWNER_ID, DEMO_SHOP_ID } from '../../../src/backoffice/demo/seed';
import { resetFixtureSeq, seedRefund, seedSale } from '../reportFixtures';
import { as } from '../../server/harness';

/*
 * The report library over the demo café (real sales, refunds, voids, two outlets), plus the awkward cases: a void on a later
 * day than its sale, service charge with SST, and a shop next door. Every total is checked against the dashboard and the daily
 * report for the same period and outlet.
 */

type Row = Record<string, any>;
type Report = { rows: Row[]; totals?: Row; summary?: Row; count?: number; truncated?: boolean };

const DAY = 86_400_000;
const myt = (ms: number) => new Date(ms + 8 * 3_600_000).toISOString().slice(0, 10);
const sum = (rows: Row[], key: string) => rows.reduce((a, r) => a + Number(r[key] ?? 0), 0);

describe('report library', () => {
  let db: PGlite;
  let from: string;
  let to: string;
  let outlets: Array<string | null>;

  const q = <T,>(sql: string, params: unknown[] = [], user = DEMO_OWNER_ID) =>
    as(db, user, async (tx) => (await tx.query<{ r: T }>(sql, params)).rows[0]!.r);
  const report = (name: string, outlet: string | null = null, f = from, t = to) =>
    q<Report>(`select bo_report($1, $2::date, $3::date, $4::uuid) as r`, [name, f, t, outlet]);
  const core = (outlet: string | null) => q<Row[]>(`select bo_sales_summary($1::date, $2::date, $3::uuid) as r`, [from, to, outlet]);
  const dash = (outlet: string | null) =>
    q<{ totals: Row; byDay: Row[]; byHour: Row[] }>(`select bo_dashboard($1::date, $2::date, '00:00', '23:59', $3::uuid) as r`, [from, to, outlet]);

  beforeAll(async () => {
    db = await openDemoServer(null);
    from = myt(Date.now() - 20 * DAY);
    to = myt(Date.now());
    resetFixtureSeq();
    const at = (d: number, h: number) => `${myt(Date.now() - d * DAY)}T${String(h - 8).padStart(2, '0')}:00:00Z`;
    // A dine-in sale with service charge and its SST, part refunded.
    await seedSale(db, { id: 'sc1', at: at(3, 13), receiptNo: 'T1-900001', staffId: 'stf-aina', totalSen: 1166, lines: [{ variantId: 'cat-0-i0-v0', netSen: 1000, costSen: 300, qty: 2, sstSen: 60 }] });
    await db.query(`update sales set order_type = 'dine_in', service_charge_sen = 100, service_charge_sst_sen = 6, sst_sen = 66, total_sen = 1166 where id = 'sc1'`);
    await seedRefund(db, { id: 'sc1r', saleId: 'sc1', at: at(2, 11), approvedBy: 'stf-owner', lines: [{ qty: 1, netSen: 500, costSen: 300, sstSen: 30 }] });
    await db.query(`update refunds set service_charge_sen = 50, service_charge_sst_sen = 3, total_sen = 583 where id = 'sc1r'`);
    // Voided the day after it was sold.
    await seedSale(db, { id: 'late', at: at(5, 17), receiptNo: 'T1-900002', staffId: 'stf-raj', status: 'voided', lines: [{ variantId: 'cat-0-i0-v0', netSen: 700 }] });
    await seedRefund(db, { id: 'latev', saleId: 'late', at: at(4, 9), approvedBy: 'stf-owner', isVoid: true, lines: [{ qty: 1, netSen: 700, costSen: 200 }] });
    outlets = [null, ...(await db.query<{ id: string }>(`select id from outlets where shop_id = $1 order by sort_order`, [DEMO_SHOP_ID])).rows.map((r) => r.id)];
  }, 180_000);
  afterAll(async () => db.close());

  it('sales summary equals the daily report and the dashboard, per day and per outlet', async () => {
    expect(outlets).toHaveLength(3);
    for (const o of outlets) {
      const [r, c, d] = [await report('sales_summary', o), await core(o), await dash(o)];
      expect(r.rows.map((x) => x.date)).toEqual(c.map((x) => x.date));
      for (const [i, day] of c.entries()) {
        const row = r.rows[i]!;
        for (const k of ['netSen', 'sstSen', 'serviceChargeSen', 'revenueSen', 'costSen', 'profitSen', 'roundingSen'])
          expect([day.date, k, row[k]]).toEqual([day.date, k, day[k]]);
      }
      expect(sum(r.rows, 'bills')).toBe(d.totals.billCount);
      expect(sum(r.rows, 'billTotalSen')).toBe(d.totals.billNettSen);
      expect(sum(r.rows, 'discountSen')).toBe(d.totals.discountSen);
      expect(sum(r.rows, 'voids')).toBe(d.totals.voidCount);
      expect(sum(r.rows, 'refunds')).toBe(d.totals.refundCount);
      expect(sum(r.rows, 'refundedSen')).toBe(d.totals.refundsSen);
    }
    const snap = (await db.query<{ r: { summary: Row } }>(`select report_snapshot($1, $2::date) as r`, [DEMO_SHOP_ID, myt(Date.now() - 2 * DAY)])).rows[0]!.r.summary;
    const day = (await report('sales_summary')).rows.find((x) => x.date === snap.date)!;
    for (const k of ['netSen', 'sstSen', 'profitSen', 'serviceChargeSen']) expect(day[k]).toBe(snap[k]);
  });

  it('every breakdown adds back up to the same totals', async () => {
    for (const o of outlets) {
      const c = await core(o);
      const d = await dash(o);
      for (const name of ['sales_by_hour', 'sales_by_daypart', 'sales_by_staff', 'sales_by_order_type', 'sales_by_outlet', 'sales_by_payment']) {
        const r = await report(name, o);
        expect([name, sum(r.rows, 'netSen')]).toEqual([name, sum(c, 'netSen')]);
        if (name !== 'sales_by_payment') {
          expect([name, sum(r.rows, 'billTotalSen')]).toEqual([name, d.totals.billNettSen]);
          expect([name, sum(r.rows, 'refundedSen')]).toEqual([name, d.totals.refundsSen]);
        }
      }
      for (const name of ['sales_by_item', 'sales_by_category']) {
        const r = await report(name, o);
        expect([name, sum(r.rows, 'netSen'), sum(r.rows, 'costSen'), sum(r.rows, 'profitSen')])
          .toEqual([name, sum(c, 'revenueSen'), sum(c, 'costSen'), sum(c, 'profitSen')]);
      }
      const tax = await report('tax', o);
      for (const k of ['sstSen', 'netSen', 'serviceChargeSen', 'roundingSen']) expect([k, sum(tax.rows, k)]).toEqual([k, sum(c, k)]);
      expect(sum(tax.rows, 'sstItemsSen') + sum(tax.rows, 'sstServiceChargeSen')).toBe(sum(c, 'sstSen'));
      expect(sum(tax.rows, 'taxedSalesSen') + sum(tax.rows, 'untaxedSalesSen')).toBe(sum(c, 'revenueSen'));
      const disc = await report('discounts', o);
      expect(sum(disc.rows.filter((x) => x.type !== 'Points redeemed'), 'discountSen')).toBe(d.totals.discountSen);
      const ref = await report('refunds', o);
      expect(ref.totals!.amountSen).toBe(sum(c, 'refundsSen'));
      expect(sum(ref.rows, 'amountSen')).toBe(sum(c, 'refundsSen'));
    }
    const sc = (await report('tax')).rows;
    expect(sum(sc, 'sstServiceChargeSen')).toBe(3);
    expect((await report('refunds')).summary!.voids).toBeGreaterThanOrEqual(3);
  });

  it('stock, purchasing and transfer reports agree with the ledgers', async () => {
    const day = (await db.query<{ r: { stock: { wastage: Row[] } } }>(`select report_snapshot($1, $2::date) as r`, [DEMO_SHOP_ID, to])).rows[0]!.r;
    const waste = (await report('wastage', null, to, to)).rows.filter((x) => x.kind !== 'Stock-take shortage');
    expect(sum(waste, 'costSen')).toBe(sum(day.stock.wastage, 'costSen'));
    const all = (await report('wastage')).rows;
    expect(all.find((x) => x.kind === 'Lost in transfer')).toMatchObject({ qty: 2 });

    const balance = await report('stock_balance');
    const ledger = (await db.query<{ n: number }>(`select sum(qty)::int as n from stock_movements where shop_id = $1`, [DEMO_SHOP_ID])).rows[0]!.n;
    expect(sum(balance.rows, 'onHand')).toBe(ledger);
    expect(sum((await report('stock_movements', null, '2000-01-01', '2000-12-31')).rows, 'change')).toBe(0);
    const moves = (await report('stock_movements')).rows;
    expect(sum(moves, 'change')).toBe(ledger);
    for (const m of moves)
      expect(m.received - m.sold + m.returned - m.wasted + m.marked + m.adjusted + m.transferred - m.lost).toBe(m.change);

    const tr = await report('transfers');
    expect(tr.rows.map((x) => x.status).sort()).toEqual(['Cancelled', 'Draft', 'Received', 'Sent']);
    expect(tr.rows.find((x) => x.status === 'Received')).toMatchObject({ sent: 10, received: 8, short: 2 });
    expect(tr.totals!.lossSen).toBeGreaterThan(0);

    const orders = await report('purchase_orders');
    const receipts = await report('receipts');
    const spend = await report('supplier_spend');
    expect(orders.rows).toHaveLength(3);
    expect(sum(spend.rows, 'receivedSen')).toBe(receipts.totals!.receivedSen);
    expect(sum(orders.rows, 'receivedSen')).toBe(receipts.totals!.receivedSen);
    expect((await report('stocktake_variance')).rows).toEqual([]);
  });

  it('member, table, kitchen and QR reports', async () => {
    const qr = (await report('qr_orders')).rows;
    expect([sum(qr, 'orders'), sum(qr, 'rejected'), sum(qr, 'pending')]).toEqual([2, 1, 1]);
    for (const name of ['member_points_credit', 'new_members', 'top_customers', 'tables', 'kitchen_times', 'order_voids'])
      expect([name, Array.isArray((await report(name)).rows)]).toEqual([name, true]);
    const members = await db.query<{ n: number }>(`select count(*)::int as n from members where shop_id = $1`, [DEMO_SHOP_ID]);
    expect(sum((await report('new_members', null, '2000-01-01', '2000-12-31')).rows, 'members')).toBe(0);
    expect(sum((await report('new_members')).rows, 'members')).toBeLessThanOrEqual(members.rows[0]!.n);
    const top = (await report('top_customers')).rows;
    for (const t of top) expect(t.phone).not.toMatch(/^\+?\d{9,}$/);
  });

  it('table turnover, kitchen times and top customers work out from the records', async () => {
    const outlet = outlets[1]!;
    const table = (await db.query<{ id: string }>(`select id from dining_tables where shop_id = $1 and name = '1'`, [DEMO_SHOP_ID])).rows[0]!.id;
    const station = (await db.query<{ id: string }>(`select id from kitchen_stations where shop_id = $1 and name = 'Hot counter'`, [DEMO_SHOP_ID])).rows[0]!.id;
    const opened = `${myt(Date.now() - 3 * DAY)}T04:00:00Z`; // sc1 was paid at 05:00 UTC
    await db.query(`insert into open_orders (shop_id, id, outlet_id, table_id, device_id, opened_by, status, created_at) values ($1, 'oo1', $2, $3, 'T1', 'stf-aina', 'closed', $4)`,
      [DEMO_SHOP_ID, outlet, table, opened]);
    await db.query(`update sales set open_order_id = 'oo1' where id = 'sc1'`);
    expect((await report('tables', outlet)).rows).toEqual([expect.objectContaining({ table: '1', orders: 1, avgMinutes: 60, spendSen: 1166, avgSen: 1166 })]);

    for (const [id, mins] of [['k1', 6], ['k2', 30]] as const)
      await db.query(`insert into kitchen_tickets (shop_id, id, outlet_id, station_id, kind, number, sent_at, done_at)
        values ($1, $2, $3, $4, 'new', $2, $5::timestamptz, $5::timestamptz + make_interval(mins => $6))`, [DEMO_SHOP_ID, id, outlet, station, opened, mins]);
    expect((await report('kitchen_times')).rows.find((x) => x.station === 'Hot counter'))
      .toMatchObject({ tickets: 2, done: 2, avgMinutes: 18, maxMinutes: 30, late: 1 });

    const member = (await db.query<{ id: string; name: string }>(`select id, name from members where shop_id = $1 limit 1`, [DEMO_SHOP_ID])).rows[0]!;
    await db.query(`insert into sales select (jsonb_populate_record(null::sales,
      to_jsonb(s) || jsonb_build_object('id', 'mem1', 'request_id', 'req-mem1', 'receipt_no', 'T1-900003', 'member_id', $1::text, 'open_order_id', null))).*
      from sales s where s.id = 'sc1'`, [member.id]);
    expect((await report('top_customers')).rows.find((x) => x.key === member.id))
      .toMatchObject({ member: member.name, visits: 1, spendSen: 1166, avgSen: 1166 });
  });

  it('refuses strangers, tablets, other outlets, long ranges and unknown names', async () => {
    await expect(report('nope')).rejects.toThrow('rejected: unknown report');
    await expect(report('rows')).rejects.toThrow('rejected: unknown report');
    await expect(report('events')).rejects.toThrow('rejected: unknown report');
    await expect(report('sales_summary', null, '2025-01-01', '2026-01-02')).rejects.toThrow('366 days');
    await expect(report('sales_summary', null, '2025-01-01', '2026-01-01')).resolves.toBeTruthy();
    await expect(report('sales_summary', '00000000-0000-4000-8000-0000000000ff')).rejects.toThrow('rejected: unknown outlet');
    await expect(report('sales_summary', null, to, from)).rejects.toThrow('rejected: bad range');
    const device = (await db.query<{ user_id: string }>(`select user_id from app_users where device_id = 'T1'`)).rows[0]!.user_id;
    await expect(q(`select bo_report('sales_summary', $1::date, $2::date) as r`, [from, to], device)).rejects.toThrow(/rejected/);
    // Another shop's owner sees nothing of this one.
    const other = '00000000-0000-4000-8000-0000000000b9';
    await db.query(`insert into auth.users (id, email) values ($1, 'other@test.local')`, [other]);
    await as(db, other, (tx) => tx.query(`select create_shop('Other')`));
    const r = await q<Report>(`select bo_report('sales_summary', $1::date, $2::date) as r`, [from, to], other);
    expect(r.rows).toEqual([]);
    // A manager whose role has no 'reports' permission is refused.
    const manager = '00000000-0000-4000-8000-0000000000b8';
    await db.query(`insert into auth.users (id, email) values ($1, 'mgr@test.local')`, [manager]);
    await db.query(`insert into shop_roles (id, shop_id, name, permissions) values ('norep', $1, 'No reports', array['stock'])`, [DEMO_SHOP_ID]);
    await db.query(`insert into shop_members (shop_id, user_id, role, role_id) values ($1, $2, 'manager', 'norep')`, [DEMO_SHOP_ID, manager]);
    await expect(q(`select bo_report('sales_summary', $1::date, $2::date) as r`, [from, to], manager)).rejects.toThrow('rejected: no permission (reports)');
  });
});
