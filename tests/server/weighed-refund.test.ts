import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { sharedServer } from './harness';
import * as fx from './fixtures';
import { approve, line, movement, refundAction, resetReceipts, saleAction, shift, type Json } from './fixtures';

/* A weighed line is refunded whole: same qty, amounts, cost, no earlier refund, and exactly its grams back to stock. */
let db: PGlite;
let t1: string;
const server = sharedServer({ supabaseDefaults: true });
const push = (fn: string, p: Json) => fx.push(db, t1, fn, p);

beforeEach(async () => {
  resetReceipts();
  db = server();
  ({ t1 } = await fx.seedPushServer(db));
  await push('sync_push_shift', { action_id: randomUUID(), shift: shift() });
  await db.query(`update variants set sold_by = 'kg', price_sen = 1200, cost_sen = 700 where id = 'v1'`);
  const a = saleAction('w1', { payment_method: 'card', tendered_sen: null, change_sen: null, subtotal_sen: 420, total_before_rounding_sen: 420, total_sen: 420 });
  a.lines = [line('w1', 0, { qty: 1, weight_g: 350, sold_by: 'kg', rate_sen: 1200, unit_price_sen: 420, gross_sen: 420, net_sen: 420, unit_cost_sen: 245 })];
  a.movements = [movement('w1-m0', { ref_id: 'w1', qty: -350, unit_cost_sen: 700 })];
  await push('sync_push_sale', a);
});

/** A whole-line refund of the weighed line, with the pieces a test wants to break. */
function refund(id: string, o: { line?: Json; grams?: number | null; restock?: boolean } = {}): Json {
  const a = refundAction(id, 'w1', [['w1-l0', 1]], { total_before_rounding_sen: 420, total_sen: 420 });
  const restock = o.restock ?? true;
  a.refund_lines = [{ device_id: 'T1', sale_line_id: 'w1-l0', qty: 1, net_sen: 420, sst_sen: 0, cost_sen: 245, restock, ...o.line }];
  const grams = o.grams === undefined ? 350 : o.grams;
  a.movements = restock && grams !== null ? [movement(`${id}-m0`, { type: 'refund_return', qty: grams, ref_id: id, unit_cost_sen: 700 })] : [];
  return approve(a, 'refund', 'own1');
}

describe('weighed refunds at the server', () => {
  it('accepts the whole line with exactly its grams back', async () => {
    expect((await push('sync_push_refund', refund('r1'))).status).toBe('ok');
  });

  it('accepts the whole line not restocked (no grams back)', async () => {
    expect((await push('sync_push_refund', refund('r1', { restock: false }))).status).toBe('ok');
  });

  it.each([[300], [351], [0]])('rejects %s g back for a 350 g line', async (g) => {
    await expect(push('sync_push_refund', refund('r1', { grams: g }))).rejects.toThrow(/bad totals|bad payload/);
  });

  it('rejects a restocked weighed line with no stock movement, and grams for a line that is not restocked', async () => {
    await expect(push('sync_push_refund', refund('r1', { grams: null }))).rejects.toThrow(/bad totals/);
    const a = refund('r2', { restock: false });
    a.movements = [movement('r2-m0', { type: 'refund_return', qty: 350, ref_id: 'r2' })];
    await expect(push('sync_push_refund', approve(a, 'refund', 'own1'))).rejects.toThrow(/bad totals/);
  });

  it('rejects a partial amount, a different cost, and a second refund of the same line', async () => {
    await expect(push('sync_push_refund', refund('r1', { line: { net_sen: 210 } }))).rejects.toThrow(/bad totals/);
    await expect(push('sync_push_refund', refund('r2', { line: { cost_sen: 100 } }))).rejects.toThrow(/bad totals/);
    await push('sync_push_refund', refund('r3'));
    await expect(push('sync_push_refund', refund('r4'))).rejects.toThrow(/bad totals|over-refund/);
  });
});
