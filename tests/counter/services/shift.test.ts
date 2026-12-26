import { beforeEach, describe, expect, it } from 'vitest';
import { seedDemo } from '../../../src/counter/db/seed';
import type { Refund, Sale } from '../../../src/counter/db/schema';
import { NoOpenShiftError, PinError, ShiftAlreadyOpenError, ValidationError } from '../../../src/counter/services/errors';
import {
  addCashMovement,
  closeShift,
  editShiftCash,
  getOpenShift,
  openShift,
  shiftCashEvents,
} from '../../../src/counter/services/shift';
import { testDeps } from '../helpers';

type T = ReturnType<typeof testDeps>;

let reqSeq = 0;
const rid = () => `cm-${++reqSeq}`;

function makeSale(
  id: string,
  shiftId: string,
  totalSen: number,
  over: Partial<Sale> = {},
): Sale {
  return {
    id,
    requestId: `req-${id}`,
    receiptNo: `R-${id}`,
    shiftId,
    staffId: 'staff-1',
    createdAt: '2026-11-20T02:00:00.000Z',
    source: 'counter',
    preorderId: null,
    paymentMethod: 'cash',
    tenderedSen: null,
    changeSen: null,
    summary: {
      subtotalSen: totalSen,
      promotionDiscountSen: 0,
      voucherDiscountSen: 0,
      manualDiscountSen: 0,
      sstSen: 0,
      totalBeforeRoundingSen: totalSen,
      roundingAdjustmentSen: 0,
      totalSen,
      appliedPromotionIds: [],
      cartPromotionId: null,
      voucherCode: null,
    },
    voucherProvisional: false,
    voucherStatus: 'none',
    manualDiscountReasons: [],
    status: 'completed',
    ...over,
  };
}

function makeRefund(id: string, saleId: string, shiftId: string, totalSen: number, over: Partial<Refund> = {}): Refund {
  return {
    id,
    requestId: `req-${id}`,
    saleId,
    shiftId,
    staffId: 'staff-1',
    approvedBy: 'owner-1',
    reason: 'test',
    method: 'cash',
    isVoid: false,
    lines: [],
    totalBeforeRoundingSen: totalSen,
    roundingAdjustmentSen: 0,
    totalSen,
    createdAt: '2026-11-20T03:00:00.000Z',
    ...over,
  };
}

describe('shifts and cash drawer', () => {
  let deps: T;
  let staffId: string;
  let ownerId: string;
  beforeEach(async () => {
    deps = testDeps();
    const seeded = await seedDemo(deps);
    staffId = seeded.staffIds[0]!;
    ownerId = seeded.ownerId;
  });

  it('opens a shift once; a second open throws', async () => {
    expect(await getOpenShift(deps)).toBeNull();
    const s = await openShift(deps, staffId, 10000);
    expect(s.closedAt).toBeNull();
    expect((await getOpenShift(deps))?.id).toBe(s.id);
    await expect(openShift(deps, staffId, 5000)).rejects.toBeInstanceOf(ShiftAlreadyOpenError);
    expect(await deps.db.shifts.count()).toBe(1);
  });

  it('queues outbox rows for writes', async () => {
    const s = await openShift(deps, staffId, 10000);
    const m = await addCashMovement(deps, staffId, 'cash_in', 100, 'x', rid());
    const rows = await deps.db.outbox.toArray();
    expect(rows.map((r) => [r.kind, r.recordId])).toEqual([
      ['shift', s.id],
      ['cash', m.id],
    ]);
    expect(rows[0]!.payload).toEqual({ kind: 'shift', shift: s });
    expect(rows[1]!.payload).toEqual({ kind: 'cash', movement: m });
  });

  it('getOpenShift returns the latest-opened shift when two are open', async () => {
    const base = { openedBy: staffId, openingFloatSen: 0, closedAt: null, closedBy: null, countedCashSen: null, expectedCashSen: null, editedBy: null };
    await deps.db.shifts.bulkAdd([
      { ...base, id: 'a-early', openedAt: '2026-11-20T01:00:00.000Z' },
      { ...base, id: 'c-late', openedAt: '2026-11-20T05:00:00.000Z' },
      { ...base, id: 'b-mid', openedAt: '2026-11-20T03:00:00.000Z' },
    ]);
    expect((await getOpenShift(deps))?.id).toBe('c-late');
  });

  it('editShiftCash records the owner as editedBy and queues a separate shift action', async () => {
    const s = await openShift(deps, staffId, 10000);
    expect(s.editedBy).toBeNull();
    const edited = await editShiftCash(deps, '111111', s.id, { openingFloatSen: 9000 });
    expect(edited.editedBy).toBe(ownerId);
    expect((await deps.db.shifts.get(s.id))!.editedBy).toBe(ownerId);
    const rows = await deps.db.outbox.toArray();
    expect(rows.map((r) => [r.kind, r.recordId])).toEqual([
      ['shift', s.id],
      ['shift', s.id],
    ]);
    expect(rows[0]!.actionId).not.toBe(rows[1]!.actionId);
    expect(rows[0]!.payload).toEqual({ kind: 'shift', shift: s });
  });


  it('cash in and out are idempotent by requestId', async () => {
    await openShift(deps, staffId, 10000);
    const a = await addCashMovement(deps, staffId, 'cash_in', 2000, 'top-up', 'cm-same');
    const b = await addCashMovement(deps, staffId, 'cash_in', 2000, 'top-up', 'cm-same');
    expect(b).toEqual(a);
    expect(a.requestId).toBe('cm-same');
    expect(await deps.db.cashMovements.count()).toBe(1);
    expect((await deps.db.outbox.toArray()).filter((r) => r.kind === 'cash')).toHaveLength(1);
    await expect(addCashMovement(deps, staffId, 'cash_out', 500, 'ice', 'cm-same')).rejects.toThrow(
      new ValidationError('requestId reused'),
    );
    expect(await deps.db.cashMovements.count()).toBe(1);
  });
  it('cash out cannot exceed the cash in the drawer, but may equal it', async () => {
    await openShift(deps, staffId, 10000);
    await expect(addCashMovement(deps, staffId, 'cash_out', 10001, 'x', rid())).rejects.toThrow(
      new ValidationError('Not enough cash in the drawer (RM 100.00)'),
    );
    expect(await deps.db.cashMovements.count()).toBe(0);
    await addCashMovement(deps, staffId, 'cash_out', 10000, 'all', 'cm-exact');
    // A repeat of the saved movement still returns it even though the drawer is now empty.
    expect((await addCashMovement(deps, staffId, 'cash_out', 10000, 'all', 'cm-exact')).requestId).toBe('cm-exact');
    expect(await deps.db.cashMovements.count()).toBe(1);
  });

  it('closes with expected 11880 and difference -430', async () => {
    const shift = await openShift(deps, staffId, 10000);
    await addCashMovement(deps, staffId, 'cash_in', 2000, 'change top-up', rid());
    await addCashMovement(deps, staffId, 'cash_out', 500, 'buy ice', rid());
    await deps.db.sales.bulkAdd([
      makeSale('s1', shift.id, 380),
      makeSale('s2', shift.id, 1000, { paymentMethod: 'card' }),
    ]);
    const closed = await closeShift(deps, staffId, 11450);
    expect(closed.expectedCashSen).toBe(11880);
    expect(closed.countedCashSen).toBe(11450);
    expect(closed.differenceSen).toBe(-430);
    expect(closed.closedAt).not.toBeNull();
    expect(closed.closedBy).toBe(staffId);
    expect(await getOpenShift(deps)).toBeNull();
    expect((await deps.db.shifts.get(shift.id))?.expectedCashSen).toBe(11880);
  });

  it('counts refunds, voids, pre-order cash and ignores card and other shifts', async () => {
    const shift = await openShift(deps, staffId, 0);
    await deps.db.sales.bulkAdd([
      makeSale('s1', shift.id, 1000, { status: 'voided' }),
      makeSale('s2', shift.id, 500, { source: 'preorder', preorderId: 'p1' }),
      makeSale('s3', shift.id, 700, { source: 'preorder', preorderId: 'p2', paymentMethod: 'card' }),
      makeSale('s4', 'other-shift', 900),
    ]);
    await deps.db.refunds.bulkAdd([
      makeRefund('r1', 's1', shift.id, 1000, { isVoid: true }),
      makeRefund('r2', 's2', shift.id, 200, { method: 'card', requestId: 'req-r2' }),
      makeRefund('r3', 's4', 'other-shift', 100),
    ]);
    const events = await shiftCashEvents(deps, shift.id);
    expect(events).toEqual(
      expect.arrayContaining([
        { kind: 'cash_sale', roundedTotalSen: 1000 },
        { kind: 'cash_preorder_payment', roundedTotalSen: 500 },
        { kind: 'cash_refund', roundedTotalSen: 1000 },
      ]),
    );
    expect(events).toHaveLength(3);
  });

  it('addCashMovement needs an open shift and valid input', async () => {
    await expect(addCashMovement(deps, staffId, 'cash_in', 100, 'x', rid())).rejects.toBeInstanceOf(NoOpenShiftError);
    await openShift(deps, staffId, 0);
    await expect(addCashMovement(deps, staffId, 'cash_in', 100, '  ', rid())).rejects.toBeInstanceOf(ValidationError);
    await expect(addCashMovement(deps, staffId, 'cash_out', 0, 'x', rid())).rejects.toBeInstanceOf(ValidationError);
    await expect(addCashMovement(deps, staffId, 'cash_out', -5, 'x', rid())).rejects.toBeInstanceOf(ValidationError);
    expect(await deps.db.cashMovements.count()).toBe(0);
  });

  it('closeShift without an open shift throws', async () => {
    await expect(closeShift(deps, staffId, 0)).rejects.toBeInstanceOf(NoOpenShiftError);
  });

  it('editShiftCash needs the owner PIN and recomputes expected', async () => {
    const shift = await openShift(deps, staffId, 10000);
    await addCashMovement(deps, staffId, 'cash_in', 2000, 'change top-up', rid());
    await addCashMovement(deps, staffId, 'cash_out', 500, 'buy ice', rid());
    await deps.db.sales.add(makeSale('s1', shift.id, 380));
    await closeShift(deps, staffId, 11450);

    await expect(editShiftCash(deps, '222222', shift.id, { openingFloatSen: 9000 })).rejects.toBeInstanceOf(PinError);
    expect((await deps.db.shifts.get(shift.id))?.openingFloatSen).toBe(10000);

    const edited = await editShiftCash(deps, '111111', shift.id, { openingFloatSen: 9000 });
    expect(edited.openingFloatSen).toBe(9000);
    expect(edited.expectedCashSen).toBe(10880);
    expect(edited.differenceSen).toBe(570);
    expect((await deps.db.shifts.get(shift.id))?.expectedCashSen).toBe(10880);
  });

  it('editShiftCash on an open shift returns a null difference', async () => {
    const shift = await openShift(deps, staffId, 10000);
    const edited = await editShiftCash(deps, '111111', shift.id, { openingFloatSen: 9000 });
    expect(edited.openingFloatSen).toBe(9000);
    expect(edited.expectedCashSen).toBeNull();
    expect(edited.differenceSen).toBeNull();
  });

  it('editShiftCash rejects counted cash on an open shift and empty patches', async () => {
    const shift = await openShift(deps, staffId, 10000);
    await expect(editShiftCash(deps, '111111', shift.id, { countedCashSen: 100 })).rejects.toBeInstanceOf(ValidationError);
    await expect(editShiftCash(deps, '111111', shift.id, {})).rejects.toBeInstanceOf(ValidationError);
    expect((await deps.db.shifts.get(shift.id))?.countedCashSen).toBeNull();
  });

  it('editShiftCash edits counted cash on a closed shift and recomputes the difference', async () => {
    const shift = await openShift(deps, staffId, 10000);
    await deps.db.sales.add(makeSale('s1', shift.id, 380));
    await closeShift(deps, staffId, 10000);
    const edited = await editShiftCash(deps, '111111', shift.id, { countedCashSen: 10380 });
    expect(edited.expectedCashSen).toBe(10380);
    expect(edited.countedCashSen).toBe(10380);
    expect(edited.differenceSen).toBe(0);
  });

  it('concurrent openShift calls yield one shift and one ShiftAlreadyOpenError', async () => {
    const results = await Promise.allSettled([openShift(deps, staffId, 100), openShift(deps, staffId, 200)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(ShiftAlreadyOpenError);
    expect(await deps.db.shifts.count()).toBe(1);
  });

  it('openShift rejects a negative float', async () => {
    await expect(openShift(deps, staffId, -100)).rejects.toBeInstanceOf(ValidationError);
    expect(await deps.db.shifts.count()).toBe(0);
  });

  it('closeShift succeeds when expected cash is negative', async () => {
    const shift = await openShift(deps, staffId, 1000);
    await deps.db.sales.add(makeSale('old', 'yesterday-shift', 5000));
    await deps.db.refunds.add(makeRefund('r1', 'old', shift.id, 5000));
    const closed = await closeShift(deps, staffId, 0);
    expect(closed.expectedCashSen).toBe(-4000);
    expect(closed.differenceSen).toBe(4000);
  });
});
