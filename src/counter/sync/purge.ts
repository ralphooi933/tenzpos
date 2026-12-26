import { mytDayBoundsUtc, parseInstant } from '../../domain';
import type { StockMovementRecord } from '../db/schema';
import type { Deps } from '../services/deps';

/** The meta key holding the latest purge date that is waiting for the outbox to empty. */
export const PENDING_PURGE = 'pendingPurge';
/** The owner's carry-forward adjustments held back while a purge waits (so stock is not double counted). */
export const PENDING_PURGE_ROWS = 'pendingPurgeRows';

/** The server's carry-forward adjustments have ids `purge:<request id>:<variant id>`. */
const CARRY_PREFIX = 'purge:';
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Applies the owner's history deletion to this tablet with the rules the server used: sales
 * before `beforeDate` (MYT midnight) go with their lines, refunds and cash movements, except the
 * payment sale of an open (paid or ready) pre-order and any sale with a refund on or after the
 * cutoff, and cancelled unpaid pre-orders last changed before it; closed shifts before the cutoff that no remaining sale or refund points at go; and every
 * stock movement before the cutoff goes. The open shift is never touched. The owner's carry-forward
 * adjustment (dated at the cutoff) arrives by pull, so on-hand stock does not change.
 *
 * Queued actions are never lost: with anything in the outbox nothing is deleted, the date is kept
 * in meta (the latest one) and 'deferred' is returned. pullChanges retries it once the outbox is
 * empty. Everything runs in one transaction.
 */
export async function applyHistoryPurge(deps: Deps, beforeDate: string): Promise<'applied' | 'deferred'> {
  if (!DATE.test(beforeDate) || Number.isNaN(parseInstant(mytDayBoundsUtc(beforeDate).startUtc))) {
    throw new Error(`Bad purge date: ${beforeDate}`);
  }
  const { db } = deps;
  return db.transaction(
    'rw',
    [db.sales, db.saleLines, db.refunds, db.cashMovements, db.shifts, db.stockMovements, db.preorders, db.outbox, db.meta],
    async () => {
      // The latest date wins: a later purge includes everything an earlier one would delete.
      const stored = (await db.meta.get(PENDING_PURGE))?.value;
      const date = typeof stored === 'string' && DATE.test(stored) && stored > beforeDate ? stored : beforeDate;
      if ((await db.outbox.count()) > 0) {
        await db.meta.put({ key: PENDING_PURGE, value: date });
        // The old movements stay until the purge runs, so the carry-forward rows that replace them
        // wait too; they come back when it applies.
        const carry = await db.stockMovements.filter((m) => m.id.startsWith(CARRY_PREFIX)).toArray();
        if (carry.length > 0) {
          const held = ((await db.meta.get(PENDING_PURGE_ROWS))?.value ?? []) as StockMovementRecord[];
          const byId = new Map([...held, ...carry].map((m) => [m.id, m]));
          await db.meta.put({ key: PENDING_PURGE_ROWS, value: [...byId.values()] });
          await db.stockMovements.bulkDelete(carry.map((m) => m.id));
        }
        return 'deferred';
      }
      const cutoff = parseInstant(mytDayBoundsUtc(date).startUtc);
      const before = (iso: string): boolean => parseInstant(iso) < cutoff;

      const held = new Set(
        (await db.preorders.filter((p) => p.status === 'open' || p.status === 'ready').toArray()).map((p) => p.saleId),
      );
      held.delete(null); // an unpaid order has no sale to keep
      const refunds = await db.refunds.toArray();
      const refundedLater = new Set(refunds.filter((r) => !before(r.createdAt)).map((r) => r.saleId));
      const sales = await db.sales.toArray();
      const gone = new Set(sales.filter((s) => before(s.createdAt) && !held.has(s.id) && !refundedLater.has(s.id)).map((s) => s.id));
      const goneRefunds = refunds.filter((r) => gone.has(r.saleId)).map((r) => r.id);

      await db.saleLines.where('saleId').anyOf([...gone]).delete();
      await db.refunds.bulkDelete(goneRefunds);
      await db.sales.bulkDelete([...gone]);
      // Cancelled unpaid orders have no sale; they go by their last change. Open ones never do.
      await db.preorders.filter((p) => p.status === 'cancelled' && p.saleId === null && before(p.updatedAt)).delete();

      // A shift is kept while a remaining sale or refund points at it. The open one has no closedAt.
      const used = new Set<string>();
      for (const s of sales) if (!gone.has(s.id) && s.shiftId) used.add(s.shiftId);
      for (const r of refunds) if (!gone.has(r.saleId) && r.shiftId) used.add(r.shiftId);
      const oldShifts = (await db.shifts.toArray())
        .filter((s) => s.closedAt !== null && s.closedAt !== undefined && before(s.closedAt) && !used.has(s.id))
        .map((s) => s.id);
      await db.cashMovements.where('shiftId').anyOf(oldShifts).delete();
      await db.shifts.bulkDelete(oldShifts);

      await db.stockMovements.filter((m) => before(m.createdAt)).delete();

      const heldRows = ((await db.meta.get(PENDING_PURGE_ROWS))?.value ?? []) as StockMovementRecord[];
      if (heldRows.length > 0) await db.stockMovements.bulkPut(heldRows);
      await db.meta.bulkDelete([PENDING_PURGE, PENDING_PURGE_ROWS]);
      return 'applied';
    },
  );
}

/** Retries a purge that was deferred, when there is one and the outbox is empty. */
export async function retryPendingPurge(deps: Deps): Promise<void> {
  const stored = (await deps.db.meta.get(PENDING_PURGE))?.value;
  if (typeof stored !== 'string' || !DATE.test(stored)) return;
  if ((await deps.db.outbox.count()) > 0) return;
  await applyHistoryPurge(deps, stored);
}
