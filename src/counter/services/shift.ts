import { cashDifference, expectedCash, formatRM, legacyKindOf, type CashEvent, type Sen } from '../../domain';
import type { CashMovement, Shift } from '../db/schema';
import type { Deps } from './deps';
import { NoOpenShiftError, REQUEST_REUSED, ShiftAlreadyOpenError, ValidationError } from './errors';
import { actionTables } from '../sync/actions';
import { listPaymentTypes } from './paymentTypes';
import { queueOutbox } from './outbox';
import { verifyOwnerPin } from './pin';

function checkSen(value: number, label: string, { positive = false } = {}): void {
  if (!Number.isSafeInteger(value) || value < 0 || (positive && value === 0)) {
    throw new ValidationError(`${label} must be a ${positive ? 'positive' : 'non-negative'} whole number of sen`);
  }
}

/** A shift written before versions existed counts as version 1 (its open). */
const nextVersion = (s: Shift): number => (s.version ?? 1) + 1;

/** The open shift; when sync has left more than one open, the one opened last. */
export async function getOpenShift(deps: Deps): Promise<Shift | null> {
  const open = (await deps.db.shifts.toArray()).filter((s) => s.closedAt === null);
  open.sort((a, b) => (a.openedAt < b.openedAt ? 1 : a.openedAt > b.openedAt ? -1 : a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  return open[0] ?? null;
}

export async function openShift(deps: Deps, staffId: string, openingFloatSen: Sen): Promise<Shift> {
  checkSen(openingFloatSen, 'Opening float');
  const { db } = deps;
  return db.transaction('rw', actionTables(db), async () => {
    if (await getOpenShift(deps)) throw new ShiftAlreadyOpenError('A shift is already open');
    const shift: Shift = {
      id: deps.newId(),
      openedAt: deps.now().toISOString(),
      openedBy: staffId,
      openingFloatSen,
      closedAt: null,
      closedBy: null,
      countedCashSen: null,
      expectedCashSen: null,
      editedBy: null,
      version: 1,
    };
    await db.shifts.add(shift);
    await queueOutbox(deps, 'shift', shift.id);
    return shift;
  });
}

/**
 * Records cash put into or taken out of the drawer. Idempotent by requestId (one per dialog
 * open): a repeat returns the movement already written; a requestId reused for a different
 * kind or amount throws ValidationError.
 */
export async function addCashMovement(
  deps: Deps,
  staffId: string,
  kind: 'cash_in' | 'cash_out',
  sen: Sen,
  reason: string,
  requestId: string,
  /** The manager (staff id) whose permission allowed it when the staff member's own role did not. */
  approvedBy?: string,
): Promise<CashMovement> {
  checkSen(sen, 'Amount', { positive: true });
  if (reason.trim() === '') throw new ValidationError('A reason is required');
  const { db } = deps;
  return db.transaction('rw', actionTables(db), async () => {
    const prior = await db.cashMovements.where('requestId').equals(requestId).first();
    if (prior) {
      if (prior.kind !== kind || prior.sen !== sen) throw new ValidationError(REQUEST_REUSED);
      return prior;
    }
    const shift = await getOpenShift(deps);
    if (!shift) throw new NoOpenShiftError('No shift is open');
    if (kind === 'cash_out') {
      const inDrawer = expectedCash(shift.openingFloatSen, await shiftCashEvents(deps, shift.id));
      if (sen > inDrawer) throw new ValidationError(`Not enough cash in the drawer (${formatRM(Math.max(0, inDrawer))})`);
    }
    const movement: CashMovement = {
      id: deps.newId(),
      requestId,
      shiftId: shift.id,
      kind,
      sen,
      reason: reason.trim(),
      staffId,
      createdAt: deps.now().toISOString(),
    };
    await db.cashMovements.add(movement);
    await queueOutbox(deps, 'cash', movement.id, approvedBy ? { approvedBy } : undefined);
    return movement;
  });
}

/** Cash events for a shift in a deterministic order (createdAt, then id). Call inside a transaction for a consistent read. */
export async function shiftCashEvents(deps: Deps, shiftId: string): Promise<CashEvent[]> {
  const { db } = deps;
  const [sales, refunds, movements, deposits] = await Promise.all([
    db.sales.where('shiftId').equals(shiftId).toArray(),
    db.refunds.where('shiftId').equals(shiftId).toArray(),
    db.cashMovements.where('shiftId').equals(shiftId).toArray(),
    db.depositMoves.where('shiftId').equals(shiftId).toArray(),
  ]);
  const rows: { createdAt: string; id: string; event: CashEvent }[] = [];
  const types = await listPaymentTypes(deps);
  const isCash = (method: string): boolean => (types.find((t) => t.id === method)?.kind ?? legacyKindOf(method)) === 'cash';
  // A voided sale stays counted; its void refund row subtracts it.
  for (const s of sales) {
    if (!isCash(s.paymentMethod)) continue;
    rows.push({
      createdAt: s.createdAt,
      id: s.id,
      event: {
        kind: s.source === 'preorder' ? 'cash_preorder_payment' : 'cash_sale',
        // The part a deposit paid was counted when the deposit was taken.
        roundedTotalSen: s.summary.totalSen - (s.depositSen ?? 0),
      },
    });
  }
  for (const r of refunds) {
    if (!isCash(r.method)) continue;
    rows.push({ createdAt: r.createdAt, id: r.id, event: { kind: 'cash_refund', roundedTotalSen: r.totalSen } });
  }
  for (const m of movements) {
    rows.push({ createdAt: m.createdAt, id: m.id, event: { kind: m.kind, sen: m.sen } });
  }
  for (const d of deposits) {
    if (!isCash(d.method)) continue;
    rows.push({ createdAt: d.createdAt, id: d.id, event: { kind: d.kind === 'taken' ? 'cash_deposit' : 'cash_deposit_refund', sen: d.sen } });
  }
  rows.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return rows.map((r) => r.event);
}

/** Table orders with something still to pay, as far as this tablet knows. */
export function openOrderCount(deps: Deps): Promise<number> {
  return deps.db.openOrders.where('status').equals('open').count();
}

export async function closeShift(
  deps: Deps,
  staffId: string,
  countedCashSen: Sen,
  /** The manager (staff id) whose permission allowed closing when the staff member's own role did not. */
  approvedBy?: string,
  /** The manager (staff id) who allowed closing while table orders are unpaid. */
  ordersOverrideBy?: string,
): Promise<Shift & { differenceSen: Sen }> {
  checkSen(countedCashSen, 'Counted cash');
  const { db } = deps;
  return db.transaction('rw', [...actionTables(db), db.openOrders], async () => {
    const shift = await getOpenShift(deps);
    if (!shift) throw new NoOpenShiftError('No shift is open');
    if (!ordersOverrideBy && (await openOrderCount(deps)) > 0) {
      throw new ValidationError('There are unpaid table orders. Take payment first, or ask a manager to close anyway.');
    }
    const expectedCashSen = expectedCash(shift.openingFloatSen, await shiftCashEvents(deps, shift.id));
    const closed: Shift = {
      ...shift,
      closedAt: deps.now().toISOString(),
      closedBy: staffId,
      countedCashSen,
      expectedCashSen,
      version: nextVersion(shift),
    };
    await db.shifts.put(closed);
    await queueOutbox(deps, 'shift', closed.id, {
      ...(approvedBy ? { approvedBy } : {}),
      ...(ordersOverrideBy ? { ordersOverrideBy } : {}),
    });
    return { ...closed, differenceSen: cashDifference(countedCashSen, expectedCashSen) };
  });
}

export async function editShiftCash(
  deps: Deps,
  ownerPin: string,
  shiftId: string,
  patch: { openingFloatSen?: Sen; countedCashSen?: Sen },
): Promise<Shift & { differenceSen: Sen | null }> {
  if (patch.openingFloatSen !== undefined) checkSen(patch.openingFloatSen, 'Opening float');
  if (patch.countedCashSen !== undefined) checkSen(patch.countedCashSen, 'Counted cash');
  if (patch.openingFloatSen === undefined && patch.countedCashSen === undefined) {
    throw new ValidationError('Nothing to edit');
  }
  // WebCrypto is async, so verify before opening the Dexie transaction.
  const owner = await verifyOwnerPin(deps, ownerPin);
  const { db } = deps;
  return db.transaction('rw', actionTables(db), async () => {
    const shift = await db.shifts.get(shiftId);
    if (!shift) throw new ValidationError('Shift not found');
    if (patch.countedCashSen !== undefined && shift.closedAt === null) {
      throw new ValidationError('Counted cash cannot be set on an open shift');
    }
    const updated: Shift = { ...shift, editedBy: owner.id, version: nextVersion(shift) };
    if (patch.openingFloatSen !== undefined) updated.openingFloatSen = patch.openingFloatSen;
    if (patch.countedCashSen !== undefined) updated.countedCashSen = patch.countedCashSen;
    let differenceSen: Sen | null = null;
    if (updated.closedAt !== null) {
      updated.expectedCashSen = expectedCash(updated.openingFloatSen, await shiftCashEvents(deps, shiftId));
      if (updated.countedCashSen !== null) differenceSen = cashDifference(updated.countedCashSen, updated.expectedCashSen);
    }
    await db.shifts.put(updated);
    // Signed with the owner's PIN just entered, so the server can tell this edit from one made without it.
    await queueOutbox(deps, 'shift', updated.id, { approvedBy: owner.id });
    return { ...updated, differenceSen };
  });
}
