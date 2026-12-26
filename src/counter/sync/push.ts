import { ensureBoCollectMovements } from './boCollect';
import { startUndoKey, undoRefusedStart, undoTables } from '../services/events';
import { normalizeVoucherCode } from '../../domain';
import type { OutboxRow, Preorder, Sale } from '../db/schema';
import type { Deps } from '../services/deps';
import { remapMember, memberRemapTables } from './memberRemap';
import { fromServerRow, toServer } from './mapping';
import { AuthSyncError, RejectedSyncError, type SyncTransport } from './transport';

export interface PushResult {
  pushed: number;
  problems: number;
  stoppedBy: 'done' | 'transient' | 'auth';
}

interface SaleResult {
  status: 'ok' | 'duplicate';
  voucherStatus: 'none' | 'confirmed' | 'conflict';
  voucherUsedCount: number | null;
}

interface ConflictResult {
  status: 'ok' | 'duplicate' | 'conflict';
  server?: Record<string, unknown> | null;
}

/**
 * Drains the outbox into the server's push RPCs, oldest first. Each row is sent as its stored
 * snapshot plus its actionId, so a retry is the same request and the server's idempotency makes
 * it safe. A rejected row moves to syncProblems and the rest go on; a transient or auth failure
 * stops the run with the row (and everything after it) still queued. So does a row the client
 * itself cannot map or apply (a bug, not the server's answer): it stays queued, reported as
 * 'transient', and the run never rejects.
 */
export async function pushOutbox(deps: Deps, transport: SyncTransport, deviceId: string): Promise<PushResult> {
  const { db } = deps;
  let pushed = 0;
  let problems = 0;
  for (;;) {
    const row = await db.outbox.orderBy('seq').first();
    if (!row) return { pushed, problems, stoppedBy: 'done' };
    let call: ReturnType<typeof toServer>;
    try {
      call = toServer(row.payload, deviceId);
    } catch {
      return { pushed, problems, stoppedBy: 'transient' };
    }
    let result: unknown;
    try {
      result = await transport.rpc(call.rpc, { p: { action_id: row.actionId, ...call.payload } });
    } catch (e) {
      if (e instanceof RejectedSyncError) {
        await moveToProblems(deps, row, e.message);
        problems++;
        continue;
      }
      // Anything else, classified or not, is retried later: the row stays queued.
      return { pushed, problems, stoppedBy: e instanceof AuthSyncError ? 'auth' : 'transient' };
    }
    // A refusal the server returns as a result (it must keep a record of the action, which an
    // exception would roll back): permanent, exactly as a raised 'rejected: ...'.
    const refusal = result as { status?: unknown; reason?: unknown } | null;
    if (refusal?.status === 'rejected') {
      await moveToProblems(deps, row, `rejected: ${typeof refusal.reason === 'string' ? refusal.reason : 'unknown'}`);
      problems++;
      continue;
    }
    try {
      await applySuccess(deps, row, result);
    } catch {
      // The server has it; the retry is answered 'duplicate' and applied then.
      return { pushed, problems, stoppedBy: 'transient' };
    }
    pushed++;
  }
}

function moveToProblems(deps: Deps, row: OutboxRow, error: string): Promise<void> {
  const { db } = deps;
  const refusedStart = row.payload.kind === 'event' && row.payload.op === 'start';
  return db.transaction('rw', [db.syncProblems, ...undoTables(db)], async () => {
    await db.syncProblems.add({ row, error, at: deps.now().toISOString() });
    await db.outbox.delete(row.seq!);
    if (refusedStart) await undoRefusedStart(deps, row);
  });
}

function applySuccess(deps: Deps, row: OutboxRow, result: unknown): Promise<void> {
  const { db } = deps;
  const at = deps.now().toISOString();
  const tables = [db.outbox, db.sales, db.vouchers, db.preorders, db.stockMovements, db.shifts, db.syncConflicts, db.meta, ...memberRemapTables(db)];
  return db.transaction('rw', tables, async () => {
    await db.outbox.delete(row.seq!);
    if (row.payload.kind === 'event' && row.payload.op === 'start') await db.meta.delete(startUndoKey(row.recordId));
    if (row.kind === 'sale') {
      const r = result as SaleResult;
      const sale = await db.sales.get(row.recordId);
      if (!sale) return;
      // voucherProvisional stays in step with voucherStatus: the server has decided, so false.
      const changes: Partial<Sale> = { voucherStatus: r.voucherStatus, voucherProvisional: false };
      await db.sales.update(sale.id, changes);
      // The server holds the buyer's details now; the tablet forgets them.
      delete sale.buyer;
      await db.sales.where('id').equals(sale.id).modify((s) => {
        delete s.buyer;
      });
      const code = sale.summary.voucherCode;
      if (code !== null && r.voucherUsedCount !== null) {
        // The server's count becomes the new base; this sale no longer counts as provisional.
        // A 'duplicate' carries the count from when the sale first went through, and a pull since
        // may have brought a newer one: then it only raises the base, never lowers it. (Skipping it
        // outright would leave this sale counted nowhere until the next pull.)
        const norm = normalizeVoucherCode(code);
        const n = r.voucherUsedCount;
        await db.vouchers
          .filter((v) => normalizeVoucherCode(v.code) === norm)
          .modify((v) => {
            v.usedCount = r.status === 'duplicate' ? Math.max(v.usedCount, n) : n;
          });
      }
      if (r.voucherStatus === 'conflict') {
        await db.syncConflicts.add({ kind: 'voucher', recordId: sale.id, local: { ...sale, ...changes }, server: r, at });
      }
    } else if (row.kind === 'preorder') {
      const r = result as ConflictResult;
      // A server row in the result means the tablet's update did not stand ('conflict').
      if (r.server === null || r.server === undefined) return;
      const server = fromServerRow('preorders', r.server) as Preorder;
      const local = await db.preorders.get(row.recordId);
      // Every later queued action for this pre-order was built on the update that failed, so it
      // is not sent either: it moves to syncConflicts with its snapshot.
      const later = await db.outbox
        .where('kind')
        .equals('preorder')
        .filter((x) => x.recordId === row.recordId)
        .sortBy('seq');
      // The local row is what the failed actions made of it, unless it has moved past them since
      // (a replayed conflict after a newer pull). The server row replaces it in the first case, or
      // whenever the server's is at least as new; a local row newer than both stays.
      const chainVersion = Math.max(
        ...[row, ...later].map((x) => (x.payload.kind === 'preorder' ? x.payload.preorder.version : 0)),
      );
      if (!local || server.version >= local.version || local.version <= chainVersion) await db.preorders.put(server);
      await db.syncConflicts.add({ kind: 'preorder', recordId: row.recordId, local: local ?? null, server, at });
      for (const x of later) {
        await db.syncConflicts.add({ kind: 'preorder', recordId: x.recordId, local: x.payload, server, at });
        await db.outbox.delete(x.seq!);
      }
      // Stock rule: local stock follows the local pre-order's status. While it is not collected
      // its units are reserved, so its preorder_collect movements leave the ledger (the conflict
      // entries keep them); counting both would take the units off twice.
      const now = await db.preorders.get(row.recordId);
      if (now && now.status !== 'collected') {
        const variantIds = [...new Set([...(local?.lines ?? []), ...now.lines].map((l) => l.variantId))];
        if (variantIds.length > 0) {
          await db.stockMovements
            .where('variantId')
            .anyOf(variantIds)
            .filter((m) => m.type === 'preorder_collect' && m.refId === row.recordId)
            .delete();
        }
      } else if (now) {
        // Collected here or on the back office: a back-office collect has no movement on this
        // tablet yet, and the unit must leave on-hand once.
        await ensureBoCollectMovements(db, now);
      }
    } else if (row.kind === 'member') {
      const r = result as { status?: string; memberId?: string };
      // The server has the number now (or already had it): the tablet no longer keeps the full phone.
      await db.members.where('id').equals(row.recordId).modify((m) => {
        delete m.phone;
      });
      // The phone was already a member on the server: this tablet adopts that member. Everything queued or
      // saved against the temporary local id is pointed at the server's, then the temporary member goes.
      if (r.status !== 'conflict' || typeof r.memberId !== 'string' || r.memberId === row.recordId) return;
      await remapMember(db, row.recordId, r.memberId);
    } else if (row.kind === 'shift') {
      const r = result as ConflictResult;
      if (r.status === 'conflict') {
        // The server's shift was changed since this snapshot was built (an owner edit, or an
        // auto-close). The tablet's cash record stays as it is; the owner sorts it out.
        const local = await db.shifts.get(row.recordId);
        await db.syncConflicts.add({ kind: 'shift', recordId: row.recordId, local: local ?? null, server: r.server ?? null, at });
      }
    }
  });
}
