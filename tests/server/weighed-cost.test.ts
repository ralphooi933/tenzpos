import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { DEFAULT_SHOP, sharedServer } from './harness';
import * as fx from './fixtures';
import { line, movement, resetReceipts, saleAction, shift, type Json } from './fixtures';

/* A weighed movement is costed as a whole: grams x cost per kg, rounded once (RM 1.00/kg must not become 0 sen per gram). */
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
  await db.query(`update variants set sold_by = 'kg', price_sen = 1200, cost_sen = 100 where id = 'v1'`);
});

const snapshot = async () =>
  (await one<{ r: { detail: { stockMovements: Array<{ type: string; qty: number; unitCostSen: number; costSen: number }> }; stock: { wastage: Array<{ qty: number; costSen: number }>; stockIns: Array<{ qty: number; costSen: number }> } } }>(
    `select report_snapshot($1::uuid, '2026-11-21'::date) as r`, [DEFAULT_SHOP],
  )).r;

describe('movement_cost_sen', () => {
  const cost = async (q: number, u: number, sold: string) => (await one<{ c: string }>(`select app.movement_cost_sen($1, $2, $3) as c`, [q, u, sold])).c;
  it('costs the whole quantity once, half up, signed like the quantity', async () => {
    expect(Number(await cost(350, 100, 'kg'))).toBe(35);
    expect(Number(await cost(-350, 100, 'kg'))).toBe(-35);
    expect(Number(await cost(125, 330, '100g'))).toBe(413);
    expect(Number(await cost(1, 500, 'kg'))).toBe(1);
    expect(Number(await cost(3, 200, 'unit'))).toBe(600);
  });
});

describe('daily report costs a weighed movement as a whole', () => {
  it('costs a 350 g sale at 35 sen, and wastage and stock-in by weight, not by grams x cost per kg', async () => {
    const a = saleAction('w1', { payment_method: 'card', tendered_sen: null, change_sen: null, subtotal_sen: 420, total_before_rounding_sen: 420, total_sen: 420 });
    a.lines = [line('w1', 0, { qty: 1, weight_g: 350, sold_by: 'kg', rate_sen: 1200, unit_price_sen: 420, gross_sen: 420, net_sen: 420, unit_cost_sen: 35 })];
    a.movements = [movement('w1-m0', { ref_id: 'w1', qty: -350, unit_cost_sen: 100 })];
    await push('sync_push_sale', a);
    await db.query(
      `insert into stock_movements (id, device_id, variant_id, type, qty, unit_cost_sen, created_at, staff_id, supplier_name, reason) values
         ('in1', 'T1', 'v1', 'supplier_in', 5000, 100, $1, 'stf1', 'S', null),
         ('wa1', 'T1', 'v1', 'disposal', -200, 100, $1, 'stf1', null, 'dropped')`, [fx.T0],
    );
    const r = await snapshot();
    const sale = r.detail.stockMovements.find((m) => m.type === 'sale')!;
    expect(sale).toMatchObject({ qty: -350, unitCostSen: 100, costSen: -35 });
    expect(r.stock.stockIns[0]).toMatchObject({ qty: 5000, costSen: 500 }); // 5 kg at RM 1.00
    expect(r.stock.wastage[0]).toMatchObject({ qty: 200, costSen: 20 });
  });

  it('does not rewrite a recorded weighed movement cost from the variant current cost', async () => {
    // The migration no longer backfills from variants.cost_sen: a historical sale keeps the cost it was recorded with.
    await db.query(
      `insert into stock_movements (id, device_id, variant_id, type, qty, unit_cost_sen, created_at, staff_id)
       values ('old1', 'T1', 'v1', 'sale', -350, 0, $1, 'stf1')`, [fx.T0],
    );
    expect((await snapshot()).detail.stockMovements.find((m) => m.type === 'sale')).toMatchObject({ unitCostSen: 0, costSen: 0 });
  });
});
