import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { as, sharedServer } from './harness';
import * as fx from './fixtures';
import { line, resetReceipts, saleAction, shift, type Json } from './fixtures';

/* Stage 5a: order type, service charge and queue number on the sync path and in the reports. */
let db: PGlite;
let t1: string;
const server = sharedServer({ supabaseDefaults: true });
const push = (fn: string, p: Json) => fx.push(db, t1, fn, p);
const one = <T>(sql: string, params: unknown[] = []) => fx.one<T>(db, sql, params);

beforeEach(async () => {
  resetReceipts();
  db = server();
  ({ t1 } = await fx.seedPushServer(db));
  await push('sync_push_shift', { action_id: randomUUID(), shift: shift() });
  await db.query(`insert into settings (id, shop_id) select 'settings', shop_id from shifts limit 1 on conflict do nothing`);
});

/** A card sale: one line of 3 x 450 = 1350, with the given service charge. */
function sale(id: string, charge: number | null, over: Json = {}, chargeSst = 0): Json {
  const total = 1350 + (charge ?? 0) + chargeSst;
  const a = saleAction(id, {
    payment_method: 'card', tendered_sen: null, change_sen: null, subtotal_sen: 1350, sst_sen: chargeSst,
    total_before_rounding_sen: total, total_sen: total,
    ...(charge === null ? {} : { order_type: 'dine_in', service_charge_sen: charge, service_charge_sst_sen: chargeSst, queue_no: 'T1-007' }),
    ...over,
  });
  a.lines = [line(id, 0, { unit_price_sen: 450, qty: 3, gross_sen: 1350, net_sen: 1350 })];
  a.movements = [];
  return a;
}

const settings = () =>
  db.query(`update settings set order_types = '{takeaway,dine_in}', service_charge_bp = 1000 where id = 'settings'`);
const stored = (id: string) =>
  one<{ order_type: string; service_charge_sen: number; queue_no: string | null; review_flags: string[] }>(
    `select order_type, service_charge_sen, queue_no, review_flags from sales where id = $1`, [id]);

const refund = (id: string, saleId: string, qty: number, charge: number | null): Json => {
  const total = 450 * qty + (charge ?? 0);
  const a = fx.refundAction(id, saleId, [[`${saleId}-l0`, qty]], {
    method: 'card', total_before_rounding_sen: total, total_sen: total,
    ...(charge === null ? {} : { service_charge_sen: charge, service_charge_sst_sen: 0 }),
  });
  a.movements = [];
  return a;
};

describe('order types on the server', () => {
  it('starts with takeaway only and no charge', async () => {
    expect(await one(`select order_types, service_charge_bp, sst_on_service_charge from settings where id = 'settings'`))
      .toEqual({ order_types: ['takeaway'], service_charge_bp: 0, sst_on_service_charge: false });
  });

  it("stores a sale that names no order type as takeaway with no service charge, and says so when the shop charges one", async () => {
    await db.query(`update settings set service_charge_bp = 1000, service_charge_order_types = '{takeaway}' where id = 'settings'`);
    expect((await push('sync_push_sale', sale('s1', null))).status).toBe('ok');
    expect(await stored('s1')).toEqual({ order_type: 'takeaway', service_charge_sen: 0, queue_no: null, review_flags: ['service_charge_differs'] });
  });

  it('stores the order fields, and flags a charge or order type that differs from the settings without refusing', async () => {
    await settings();
    await push('sync_push_sale', sale('s1', 135));
    expect(await stored('s1')).toEqual({ order_type: 'dine_in', service_charge_sen: 135, queue_no: 'T1-007', review_flags: [] });
    await push('sync_push_sale', sale('s2', 100));
    expect((await stored('s2')).review_flags).toEqual(['service_charge_differs']);
    await push('sync_push_sale', sale('s3', 0, { order_type: 'delivery' }));
    expect((await stored('s3')).review_flags).toEqual(['order_type_differs']);
    await push('sync_push_sale', sale('s4', 0, { order_type: 'drive_through' }));
    expect(await stored('s4')).toMatchObject({ order_type: 'takeaway', review_flags: ['order_type_differs'] });
  });

  it('still refuses totals that do not add up', async () => {
    await expect(push('sync_push_sale', sale('s1', 135, { total_sen: 1350, total_before_rounding_sen: 1350 }))).rejects.toThrow(/bad totals/);
  });

  it('refunds the charge in parts, never more than was taken, and flags an unexpected share', async () => {
    await settings();
    await push('sync_push_sale', sale('s1', 135));
    await push('sync_push_refund', refund('r1', 's1', 1, 45));
    await expect(push('sync_push_refund', refund('r2', 's1', 1, 91))).rejects.toThrow(/over-refund/);
    await push('sync_push_refund', refund('r3', 's1', 1, 40));
    const flags = await db.query(`select detail from owner_flags where kind = 'sale_review'`);
    expect(flags.rows).toHaveLength(1);
    await push('sync_push_refund', refund('r4', 's1', 1, null));
    const back = await one<{ n: number }>(`select sum(service_charge_sen)::int as n from refunds`);
    expect(back.n).toBe(85);
  });

  it('shows the service charge on its own line and the totals balance', async () => {
    await settings();
    await db.query(`update settings set sst_enabled = true, sst_rate_bp = 600, sst_on_service_charge = true where id = 'settings'`);
    await push('sync_push_sale', sale('s1', 135, {}, 8));
    await push('sync_push_refund', refund('r1', 's1', 1, 45));
    const snap = await one<{ r: { summary: Record<string, number>; detail: { payments: Record<string, number>[] } } }>(
      `select report_snapshot((select shop_id from sales where id = 's1'), (select business_date from sales where id = 's1')) as r`);
    const m = snap.r.summary;
    expect(m.serviceChargeSen).toBe(90);
    expect(m.sstSen).toBe(8);
    expect(m.netSen).toBe(m.revenueSen! + m.sstSen! + m.serviceChargeSen! + m.roundingSen!);
    expect(snap.r.detail.payments.map((p) => p.serviceChargeSen).sort()).toEqual([-45, 135].sort());
  });

  it('puts the service charge in the dashboard figures, with and without an outlet', async () => {
    await settings();
    await push('sync_push_sale', sale('s1', 135));
    const { owner, day } = await one<{ owner: string; day: string }>(
      `select (select user_id from shop_members limit 1) as owner, (select business_date::text from sales where id = 's1') as day`);
    for (const extra of ['', ', null::uuid']) {
      const r = await as(db, owner, async (tx) =>
        (await tx.query<{ r: { totals: Record<string, number> } }>(
          `select bo_dashboard($1::date, $1::date, '00:00', '23:59'${extra}) as r`, [day])).rows[0]!.r);
      expect(r.totals.serviceChargeSen).toBe(135);
    }
  });
});
