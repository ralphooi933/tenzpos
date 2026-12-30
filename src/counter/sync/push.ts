import { ensureBoCollectMovements } from './boCollect';
import { startUndoKey, undoRefusedStart, undoTables } from '../services/events';
import { normalizeVoucherCode } from '../../domain';
import type { OutboxRow, Preorder, Sale } from '../db/schema';
import type { Deps } from '../services/deps';
import { remapMember, memberRemapTables } from './memberRemap';
import { memberDelta, sentMemberDeltas, SENT_MEMBER } from '../services/members';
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

/** What the server really counted for a member on a sale; absent from a server that does not send it. */
interface CountedLoyalty {
  points_earned?: unknown;
  points_redeemed?: unknown;
  credit_used_sen?: unknown;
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
    // Another tab may have dealt with this row while it was being sent here.
    if (!(await db.outbox.get(row.seq!))) return;
    await db.syncProblems.add({ row, error, at: deps.now().toISOString() });
    await db.outbox.delete(row.seq!);
    if (refusedStart) await undoRefusedStart(deps, row);
  });
}

/**
 * Writes the server's loyalty figures on the sale and returns the payload as the server counted it. A refund already made
 * works from the stored sale, so it follows. A pre-order's answer is about its payment sale, which was sent just before:
 * what that send kept for the balance is then corrected by the difference.
 */
async function storeCountedLoyalty(deps: Deps, row: OutboxRow, result: unknown): Promise<OutboxRow['payload']> {
  const { db } = deps;
  const p = row.payload;
  const counted = (result as { loyalty?: CountedLoyalty | null } | null)?.loyalty;
  const saleId = p.kind === 'sale' ? p.sale.id : p.kind === 'preorder' ? p.preorder.saleId : null;
  if (!counted || !saleId) return p;
  const sale = await db.sales.get(saleId);
  if (!sale?.memberId) return p;
  const figure = (v: unknown, was: number): number => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : was);
  const now = {
    pointsEarned: figure(counted.points_earned, sale.pointsEarned ?? 0),
    pointsRedeemed: figure(counted.points_redeemed, sale.pointsRedeemed ?? 0),
    creditUsedSen: figure(counted.credit_used_sen, sale.creditUsedSen ?? 0),
  };
  await db.sales.update(sale.id, now);
  if (p.kind === 'sale') return { ...p, sale: { ...p.sale, ...now } };
  const points = now.pointsEarned - now.pointsRedeemed - ((sale.pointsEarned ?? 0) - (sale.pointsRedeemed ?? 0));
  const creditSen = (sale.creditUsedSen ?? 0) - now.creditUsedSen;
  const sent = await sentMemberDeltas(deps);
  // Once a pull has brought the balance, there is nothing left to correct.
  if ((points !== 0 || creditSen !== 0) && sent.some((d) => d.memberId === sale.memberId)) {
    await db.meta.put({ key: SENT_MEMBER, value: [...sent, { memberId: sale.memberId, points, creditSen }] });
  }
  return p;
}

function applySuccess(deps: Deps, row: OutboxRow, result: unknown): Promise<void> {
  const { db } = deps;
  const at = deps.now().toISOString();
  const tables = [db.outbox, db.sales, db.vouchers, db.preorders, db.stockMovements, db.shifts, db.syncConflicts, db.meta, db.saleLines, db.refunds, ...memberRemapTables(db)];
  return db.transaction('rw', tables, async () => {
    await db.outbox.delete(row.seq!);
    // The server's counted points and credit replace the tablet's on the sale, before anything is worked out from it.
    const counted = await storeCountedLoyalty(deps, row, result);
    // The member's balance here is from before this action: it stays counted until a pull brings a newer one.
    const delta = await memberDelta(deps, counted);
    if (delta) await db.meta.put({ key: SENT_MEMBER, value: [...(await sentMemberDeltas(deps)), delta] });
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
