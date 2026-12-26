import type { OutboxRow } from '../db/schema';
import type { Deps } from '../services/deps';
import { verifyOwnerPin } from '../services/pin';

/**
 * Re-queues every row the server rejected, oldest problem first, with its original actionId and
 * snapshot: the server's idempotency still recognises it, and a fixed server takes it. An action
 * that is already queued again is not added twice. Owner PIN only.
 */
export async function retryProblems(deps: Deps, pin: string): Promise<{ requeued: number }> {
  await verifyOwnerPin(deps, pin);
  const { db } = deps;
  return db.transaction('rw', db.outbox, db.syncProblems, async () => {
    const problems = await db.syncProblems.orderBy('id').toArray();
    let requeued = 0;
    for (const p of problems) {
      const queued = await db.outbox.where('actionId').equals(p.row.actionId).count();
      // A refused event start was undone on this tablet: sending it again would start an event the tablet does not have.
      const undone = p.row.payload.kind === 'event' && p.row.payload.op === 'start';
      if (queued === 0 && !undone) {
        const row: OutboxRow = {
          actionId: p.row.actionId,
          kind: p.row.kind,
          recordId: p.row.recordId,
          payload: p.row.payload,
          createdAt: p.row.createdAt,
        };
        await db.outbox.add(row);
        requeued++;
      }
      await db.syncProblems.delete(p.id!);
    }
    return { requeued };
  });
}

/** Drops one problem: the owner has dealt with it by hand. The local record stays. Owner PIN only. */
export async function dismissProblem(deps: Deps, pin: string, id: number): Promise<void> {
  await verifyOwnerPin(deps, pin);
  await deps.db.syncProblems.delete(id);
}
