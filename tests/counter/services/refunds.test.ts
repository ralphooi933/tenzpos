import { beforeEach, describe, expect, it } from 'vitest';
import type { CartInput } from '../../../src/domain';
import { seedDemo } from '../../../src/counter/db/seed';
import { NoOpenShiftError, PinError, ValidationError } from '../../../src/counter/services/errors';
import { refundSale, remainingQty, voidSale } from '../../../src/counter/services/refunds';
import { completeSale } from '../../../src/counter/services/sales';
import { closeShift, getOpenShift, openShift } from '../../../src/counter/services/shift';
import { testDeps } from '../helpers';
import { makeCampaign, makeCondition } from '../../fixtures/catalog';

type T = ReturnType<typeof testDeps>;

const OWNER_PIN = '111111';

const cartOf = (
  variantId: string,
  qty: number,
  paymentMethod: CartInput['paymentMethod'] = 'card',
  voucherCode: string | null = null,
): CartInput => ({
  lines: [{ lineId: 'l1', variantId, qty, manualDiscount: null }],
  cartManualDiscount: null,
  voucherCode,
  paymentMethod,
});

describe('refunds and voids', () => {
  let deps: T;
  let aina: string;
  let ownerId: string;

  beforeEach(async () => {
    deps = testDeps();
    const seeded = await seedDemo(deps);
    aina = seeded.staffIds[0]!;
    ownerId = seeded.ownerId;
    await openShift(deps, aina, 10000);
  });

  const sell = (qty: number, method: CartInput['paymentMethod'] = 'card', requestId = 'sale-1') =>
    completeSale(deps, {
      requestId,
      staffId: aina,
      cart: cartOf('croissant', qty, method),
      tenderedSen: method === 'cash' ? 5000 : null,
    });

  const onHand = async (variantId: string): Promise<number> =>
    (await deps.db.stockMovements.where('variantId').equals(variantId).toArray()).reduce((n, m) => n + m.qty, 0);

  let seq = 0;
  const refund = (
    saleId: string,
    lineId: string,
    qty: number,
    over: { requestId?: string; ownerPin?: string; reason?: string; restock?: boolean } = {},
  ) =>
    refundSale(deps, {
      requestId: over.requestId ?? `rf-${++seq}`,
      staffId: aina,
      ownerPin: over.ownerPin ?? OWNER_PIN,
      saleId,
      reason: over.reason ?? 'Customer changed mind',
      lines: [{ saleLineId: lineId, qty, restock: over.restock ?? true }],
    });

  it('refunds in parts and rejects more than the remaining quantity', async () => {
    const { sale, lines } = await sell(3);
    expect(sale.summary.totalSen).toBe(1350);
    const lineId = lines[0]!.id;

    const r1 = await refund(sale.id, lineId, 1);
    expect(r1.totalSen).toBe(450);
    expect(r1.method).toBe('card');
    expect(r1.isVoid).toBe(false);
    expect(r1.approvedBy).toBe(ownerId);
    expect(r1.staffId).toBe(aina);
    expect(r1.shiftId).toBe((await getOpenShift(deps))!.id);
    const r2 = await refund(sale.id, lineId, 2);
    expect(r2.totalSen).toBe(900);

    const err = await refund(sale.id, lineId, 1).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toContain('exceeds remaining');
    expect(await deps.db.refunds.count()).toBe(2);
    expect((await deps.db.sales.get(sale.id))!.status).toBe('completed');
  });

  it('refunds a 15% promo cash sale with the same rounding as the sale', async () => {
    await deps.db.campaigns.add(makeCampaign({ id: 'c1', name: '15% croissant', startsAt: '2026-11-01T00:00:00+08:00', endsAt: '2026-12-01T00:00:00+08:00' }));
    await deps.db.promotions.add(
      makeCondition('p15', { type: 'percent_off', bp: 1500 }, { kind: 'items', variantIds: ['croissant'], categoryIds: [] }, { name: '15% croissant' }),
    );
    const { sale, lines } = await sell(1, 'cash');
    expect(sale.summary.totalBeforeRoundingSen).toBe(382);
    expect(sale.summary.totalSen).toBe(380);
    const r = await refund(sale.id, lines[0]!.id, 1);
    expect(r.totalBeforeRoundingSen).toBe(382);
    expect(r.totalSen).toBe(380);
    expect(r.roundingAdjustmentSen).toBe(-2);
  });

  it('requires the owner PIN and a non-empty reason, and writes nothing on failure', async () => {
    const { sale, lines } = await sell(1);
    const staffPin = await refund(sale.id, lines[0]!.id, 1, { ownerPin: '222222' }).catch((e: unknown) => e);
    expect(staffPin).toBeInstanceOf(PinError);
    const blank = await refund(sale.id, lines[0]!.id, 1, { reason: '   ' }).catch((e: unknown) => e);
    expect(blank).toBeInstanceOf(ValidationError);
    expect(await deps.db.refunds.count()).toBe(0);
  });

  it('validates quantities and line ownership', async () => {
    const a = await sell(1, 'card', 'sale-a');
    const b = await completeSale(deps, { requestId: 'sale-b', staffId: aina, cart: cartOf('muffin', 1), tenderedSen: null });
    for (const qty of [0, 1.5, -1]) {
      await expect(refund(a.sale.id, a.lines[0]!.id, qty)).rejects.toBeInstanceOf(ValidationError);
    }
    await expect(refund(a.sale.id, b.lines[0]!.id, 1)).rejects.toBeInstanceOf(ValidationError);
    await expect(refund('missing', a.lines[0]!.id, 1)).rejects.toBeInstanceOf(ValidationError);
  });

  it('restock true returns stock; restock false only writes an audit row', async () => {
    const { sale, lines } = await sell(3);
    expect(await onHand('croissant')).toBe(-3);

    const r1 = await refund(sale.id, lines[0]!.id, 2, { restock: true });
    expect(await onHand('croissant')).toBe(-1);
    const back = (await deps.db.stockMovements.toArray()).find((m) => m.type === 'refund_return')!;
    expect(back.qty).toBe(2);
    expect(back.refId).toBe(r1.id);
    expect(back.unitCostSen).toBe(lines[0]!.unitCostSen);

    const r2 = await refund(sale.id, lines[0]!.id, 1, { restock: false });
    expect(await onHand('croissant')).toBe(-1);
    const audit = (await deps.db.stockMovements.toArray()).find((m) => m.type === 'disposal')!;
    expect(audit.qty).toBe(0);
    expect(audit.reason).toBe('refund not restocked');
    expect(audit.refId).toBe(r2.id);
    expect(r2.lines[0]!.restock).toBe(false);
  });

  it('computes the amount from the stored line, not the current price', async () => {
    const { sale, lines } = await sell(1);
    await deps.db.variants.update('croissant', { priceSen: 999 });
    const r = await refund(sale.id, lines[0]!.id, 1);
    expect(r.totalSen).toBe(450);
  });

  it('is idempotent by requestId', async () => {
    const { sale, lines } = await sell(2);
    const a = await refund(sale.id, lines[0]!.id, 1, { requestId: 'same' });
    const b = await refund(sale.id, lines[0]!.id, 1, { requestId: 'same' });
    expect(b.id).toBe(a.id);
    expect(await deps.db.refunds.count()).toBe(1);
    expect((await deps.db.stockMovements.toArray()).filter((m) => m.type === 'refund_return')).toHaveLength(1);
  });

  it('queues outbox rows for the refund and its stock movements', async () => {
    const { sale, lines } = await sell(1);
    const before = await deps.db.outbox.count();
    const r = await refund(sale.id, lines[0]!.id, 1);
    const rows = (await deps.db.outbox.toArray()).slice(before);
    expect(rows.map((o) => [o.kind, o.recordId])).toEqual([['refund', r.id]]);
    const payload = rows[0]!.payload;
    if (payload.kind !== 'refund') throw new Error('expected a refund payload');
    expect(payload.movements).toHaveLength(1);
  });

  it('needs an open shift, and a completed sale', async () => {
    const { sale, lines } = await sell(2);
    await voidSale(deps, { requestId: 'v1', staffId: aina, ownerPin: OWNER_PIN, saleId: sale.id });
    await expect(refund(sale.id, lines[0]!.id, 1)).rejects.toBeInstanceOf(ValidationError);

    const other = await sell(1, 'card', 'sale-2');
    await closeShift(deps, aina, 10000);
    await expect(refund(other.sale.id, other.lines[0]!.id, 1)).rejects.toBeInstanceOf(NoOpenShiftError);
  });

  it('records a refund in a later shift against that shift', async () => {
    const { sale, lines } = await sell(1, 'cash');
    await closeShift(deps, aina, 10450);
    const later = await openShift(deps, aina, 5000);
    const r = await refund(sale.id, lines[0]!.id, 1);
    expect(r.shiftId).toBe(later.id);
    expect(r.shiftId).not.toBe(sale.shiftId);
  });

  it('voids a sale: full refund, restock, status voided', async () => {
    const { sale } = await sell(3);
    const v = await voidSale(deps, { requestId: 'v1', staffId: aina, ownerPin: OWNER_PIN, saleId: sale.id });
    expect(v.isVoid).toBe(true);
    expect(v.reason).toBe('void');
    expect(v.totalSen).toBe(1350);
    expect(v.method).toBe('card');
    expect(v.lines.every((l) => l.restock)).toBe(true);
    expect((await deps.db.sales.get(sale.id))!.status).toBe('voided');
    expect(await onHand('croissant')).toBe(0);

    const again = await voidSale(deps, { requestId: 'v1', staffId: aina, ownerPin: OWNER_PIN, saleId: sale.id });
    expect(again.id).toBe(v.id);
    expect(await deps.db.refunds.count()).toBe(1);
  });

  it('voids only the remaining quantity after a partial refund', async () => {
    const { sale, lines } = await sell(3);
    await refund(sale.id, lines[0]!.id, 1);
    const v = await voidSale(deps, { requestId: 'v1', staffId: aina, ownerPin: OWNER_PIN, saleId: sale.id });
    expect(v.totalSen).toBe(900);
    expect(v.lines[0]!.qty).toBe(2);
  });

  it('rejects a void with a staff PIN or once the sale is voided', async () => {
    const { sale } = await sell(1);
    await expect(
      voidSale(deps, { requestId: 'v0', staffId: aina, ownerPin: '222222', saleId: sale.id }),
    ).rejects.toBeInstanceOf(PinError);
    await voidSale(deps, { requestId: 'v1', staffId: aina, ownerPin: OWNER_PIN, saleId: sale.id });
    await expect(
      voidSale(deps, { requestId: 'v2', staffId: aina, ownerPin: OWNER_PIN, saleId: sale.id }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('refuses to void after the sale shift has closed', async () => {
    const { sale } = await sell(1);
    await closeShift(deps, aina, 10450);
    await expect(
      voidSale(deps, { requestId: 'v1', staffId: aina, ownerPin: OWNER_PIN, saleId: sale.id }),
    ).rejects.toBeInstanceOf(NoOpenShiftError);
    await openShift(deps, aina, 5000);
    const err = await voidSale(deps, { requestId: 'v2', staffId: aina, ownerPin: OWNER_PIN, saleId: sale.id }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ValidationError);
    expect((await deps.db.sales.get(sale.id))!.status).toBe('completed');
  });

  it('keeps a voucher used after the sale is voided', async () => {
    const { sale } = await completeSale(deps, {
      requestId: 'sv',
      staffId: aina,
      cart: cartOf('muffin', 2, 'card', 'RM5OFF'),
      tenderedSen: null,
    });
    expect(sale.summary.voucherCode).toBe('RM5OFF');
    await voidSale(deps, { requestId: 'v1', staffId: aina, ownerPin: OWNER_PIN, saleId: sale.id });
    const err = await completeSale(deps, {
      requestId: 'sv2',
      staffId: aina,
      cart: cartOf('muffin', 2, 'card', 'RM5OFF'),
      tenderedSen: null,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toContain('VOUCHER_USED_UP');
  });

  it('the refund that empties a cash sale pays what is left of its cash total', async () => {
    // Net 1146 over 3 units, cash total 1145; each unit alone rounds to 380.
    await deps.db.variants.update('croissant', { priceSen: 382 });
    const { sale, lines } = await sell(3, 'cash');
    expect(sale.summary.totalSen).toBe(1145);
    const lineId = lines[0]!.id;
    const r1 = await refund(sale.id, lineId, 1);
    const r2 = await refund(sale.id, lineId, 1);
    const r3 = await refund(sale.id, lineId, 1);
    // The running total is what is rounded: 380, then 765 - 380, then what is left.
    expect([r1.totalSen, r2.totalSen]).toEqual([380, 385]);
    expect(r3).toMatchObject({ totalBeforeRoundingSen: 382, roundingAdjustmentSen: -2, totalSen: 380 });
  });

  it('a void of a partly refunded cash sale pays what is left of its cash total', async () => {
    await deps.db.variants.update('croissant', { priceSen: 382 });
    const { sale, lines } = await sell(3, 'cash');
    const r1 = await refund(sale.id, lines[0]!.id, 1);
    expect(r1.totalSen).toBe(380);
    const v = await voidSale(deps, { requestId: 'v1', staffId: aina, ownerPin: OWNER_PIN, saleId: sale.id });
    expect(v.totalSen).toBe(765);
  });

  it('rejects a requestId already used for a refund of another sale', async () => {
    const a = await sell(2, 'card', 'sale-a');
    const b = await sell(2, 'card', 'sale-b');
    await refund(a.sale.id, a.lines[0]!.id, 1, { requestId: 'same' });
    const err = await refund(b.sale.id, b.lines[0]!.id, 1, { requestId: 'same' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toBe('requestId reused');
    const voidErr = await voidSale(deps, { requestId: 'same', staffId: aina, ownerPin: OWNER_PIN, saleId: b.sale.id }).catch(
      (e: unknown) => e,
    );
    expect((voidErr as Error).message).toBe('requestId reused');
    expect(await deps.db.refunds.count()).toBe(1);
    expect((await deps.db.sales.get(b.sale.id))!.status).toBe('completed');
  });
});

describe('remainingQty', () => {
  it('subtracts every refund from each line and ignores unknown lines', () => {
    const lines = [
      { id: 'a', qty: 3 },
      { id: 'b', qty: 2 },
    ];
    const refunds = [
      { lines: [{ saleLineId: 'a', qty: 1, netSen: 0, sstSen: 0, costSen: 0, restock: true }] },
      { lines: [{ saleLineId: 'a', qty: 1, netSen: 0, sstSen: 0, costSen: 0, restock: false }, { saleLineId: 'zzz', qty: 9, netSen: 0, sstSen: 0, costSen: 0, restock: true }] },
    ];
    expect(remainingQty(lines, refunds)).toEqual({ a: 1, b: 2 });
    expect(remainingQty(lines, [])).toEqual({ a: 3, b: 2 });
  });
});
