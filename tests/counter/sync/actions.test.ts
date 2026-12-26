import { beforeEach, describe, expect, it } from 'vitest';
import { seedDemo } from '../../../src/counter/db/seed';
import { ValidationError } from '../../../src/counter/services/errors';
import { createPreorder, setPreorderStatus } from '../../../src/counter/services/preorders';
import { refundSale, voidSale } from '../../../src/counter/services/refunds';
import { completeSale } from '../../../src/counter/services/sales';
import { openShift } from '../../../src/counter/services/shift';
import { markDown, stockIn } from '../../../src/counter/services/stock';
import { buildAction } from '../../../src/counter/sync/actions';
import { testDeps, cartOf as poCart } from '../helpers';

type T = ReturnType<typeof testDeps>;
const OWNER_PIN = '111111';

describe('action-level outbox', () => {
  let deps: T;
  let aina: string;

  beforeEach(async () => {
    deps = testDeps();
    aina = (await seedDemo(deps)).staffIds[0]!;
    await openShift(deps, aina, 10000);
    await deps.db.outbox.clear(); // drop the shift row; each test looks at its own actions
  });

  const sellTwoLines = () =>
    completeSale(deps, {
      requestId: 'r1',
      staffId: aina,
      cart: {
        lines: [
          { lineId: 'l1', variantId: 'croissant', qty: 2, manualDiscount: null },
          { lineId: 'l2', variantId: 'giftboxM', qty: 1, manualDiscount: null },
        ],
        cartManualDiscount: null,
        voucherCode: null,
        paymentMethod: 'card',
      },
      tenderedSen: null,
    });

  it('a sale with 2 lines queues exactly one sale row with its lines and movements', async () => {
    const { sale } = await sellTwoLines();
    const rows = await deps.db.outbox.toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'sale', recordId: sale.id });
    expect(typeof rows[0]!.actionId).toBe('string');
    const built = await buildAction(deps.db, rows[0]!);
    if (built.kind !== 'sale') throw new Error('expected a sale payload');
    expect(built.sale.id).toBe(sale.id);
    expect(built.lines).toHaveLength(2);
    expect(built.movements).toHaveLength(2);
    expect(rows[0]!.payload).toEqual(built);
  });

  it('a refund queues one refund row carrying its restock movements', async () => {
    const { sale, lines } = await sellTwoLines();
    const before = await deps.db.outbox.count();
    const r = await refundSale(deps, {
      requestId: 'rf-1',
      staffId: aina,
      ownerPin: OWNER_PIN,
      saleId: sale.id,
      reason: 'stale',
      lines: [{ saleLineId: lines[0]!.id, qty: 1, restock: true }],
    });
    const rows = (await deps.db.outbox.toArray()).slice(before);
    expect(rows.map((o) => [o.kind, o.recordId])).toEqual([['refund', r.id]]);
    const payload = rows[0]!.payload;
    if (payload.kind !== 'refund') throw new Error('expected a refund payload');
    expect(payload.refund.id).toBe(r.id);
    expect(payload.movements.map((m) => [m.type, m.qty, m.refId])).toEqual([['refund_return', 1, r.id]]);
  });

  it('a void queues only a refund row, flagged isVoid, with its restock movements', async () => {
    const { sale } = await sellTwoLines();
    await deps.db.outbox.clear();
    const r = await voidSale(deps, { requestId: 'v-1', staffId: aina, ownerPin: OWNER_PIN, saleId: sale.id });
    const rows = await deps.db.outbox.toArray();
    expect(rows.map((o) => [o.kind, o.recordId])).toEqual([['refund', r.id]]);
    const payload = rows[0]!.payload;
    if (payload.kind !== 'refund') throw new Error('expected a refund payload');
    expect(payload.refund.isVoid).toBe(true);
    expect(payload.movements).toHaveLength(2);
  });

  it('a mark-down queues one stock row with both movements', async () => {
    await stockIn(deps, { requestId: 'in-1', staffId: aina, variantId: 'croissant', qty: 5, source: 'baked' });
    await deps.db.outbox.clear();
    const moves = await markDown(deps, { requestId: 'md-1', staffId: aina, variantId: 'croissant', qty: 3 });
    const rows = await deps.db.outbox.toArray();
    expect(rows).toHaveLength(1);
    const out = moves.find((m) => m.type === 'markdown_out')!;
    expect(rows[0]).toMatchObject({ kind: 'stock', recordId: out.id });
    const payload = rows[0]!.payload;
    if (payload.kind !== 'stock') throw new Error('expected a stock payload');
    expect(payload.movements.map((m) => [m.type, m.qty])).toEqual([
      ['markdown_out', -3],
      ['markdown_in', 3],
    ]);
  });

  it('stock-in queues one stock row and no variants row', async () => {
    const m = await stockIn(deps, {
      requestId: 'in-2',
      staffId: aina,
      variantId: 'muffin',
      qty: 10,
      source: 'supplier',
      supplierName: 'Sweet Co',
      unitCostSen: 180,
    });
    const rows = await deps.db.outbox.toArray();
    expect(rows.map((o) => [o.kind, o.recordId])).toEqual([['stock', m.id]]);
  });

  it('collecting a pre-order queues one preorder row with its collect movements', async () => {
    const p = await createPreorder(deps, {
      requestId: 'po-1',
      staffId: aina,
      customerName: 'Siti',
      phone: '0123',
      pickupAt: '2026-11-20T15:00:00+08:00',
      notes: '',
      cart: poCart([{ variantId: 'cake6', qty: 1 }], 'card'), payment: { tenderedSen: null },
    });
    expect((await deps.db.outbox.toArray()).map((o) => [o.kind, o.recordId])).toEqual([
      ['sale', p.saleId],
      ['preorder', p.id],
    ]);
    await deps.db.outbox.clear();
    await setPreorderStatus(deps, { staffId: aina, preorderId: p.id, to: 'collected', expectedVersion: 1 });
    const rows = await deps.db.outbox.toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'preorder', recordId: p.id });
    const payload = rows[0]!.payload;
    if (payload.kind !== 'preorder') throw new Error('expected a preorder payload');
    expect(payload.preorder.status).toBe('collected');
    expect(payload.movements.map((m) => [m.type, m.variantId, m.qty, m.refId])).toEqual([
      ['preorder_collect', 'cake6', -1, p.id],
    ]);
  });

  it('buildAction rejects when the root record is gone', async () => {
    const { sale } = await sellTwoLines();
    await deps.db.sales.delete(sale.id);
    await expect(buildAction(deps.db, { kind: 'sale', recordId: sale.id })).rejects.toThrow(
      new ValidationError('outbox record missing'),
    );
  });

  it('sale then refund give two rows; the stored sale snapshot never changes', async () => {
    const { sale, lines } = await sellTwoLines();
    await refundSale(deps, {
      requestId: 'rf-2',
      staffId: aina,
      ownerPin: OWNER_PIN,
      saleId: sale.id,
      reason: 'stale',
      lines: [{ saleLineId: lines[1]!.id, qty: 1, restock: false }],
    });
    const rows = await deps.db.outbox.toArray();
    expect(rows.map((o) => o.kind)).toEqual(['sale', 'refund']);
    expect(new Set(rows.map((o) => o.actionId)).size).toBe(2);
    const snapshot = structuredClone(rows[0]!.payload);
    await deps.db.sales.update(sale.id, { status: 'voided' });
    expect((await deps.db.outbox.get(rows[0]!.seq!))!.payload).toEqual(snapshot);
    if (snapshot.kind !== 'sale') throw new Error('expected a sale payload');
    expect(snapshot.sale.status).toBe('completed');
  });
});
