import type { PromiseExtended } from 'dexie';
import type { OutboxKind } from '../db/schema';
import { buildAction, type ActionPayload } from '../sync/actions';
import { approvalAmount, makeApprovalProof, type ApprovalProof } from '../sync/approval';
import { toServer } from '../sync/mapping';
import { approvalKeyFor, approvalScopeFor, ownKeyFor } from './approvalKeys';
import type { Deps } from './deps';

/**
 * Appends one outbox row for a business action, with its snapshot payload. Call it as the last
 * write of the action's own Dexie transaction, which must include actionTables(db).
 * A Dexie promise chain, not an async function: see the note in sync/actions.ts.
 */
export function queueOutbox(
  deps: Deps,
  kind: OutboxKind,
  recordId: string,
  /** Fields the snapshot cannot rebuild from the database (e.g. who approved a catalog item). */
  extra?: Record<string, unknown>,
): PromiseExtended<void> {
  return buildAction(deps.db, { kind, recordId }).then((built) => {
    const merged = extra ? ({ ...built, ...extra } as ActionPayload) : built;
    const actionId = deps.newId();
    const payload = withProof(deps, merged, actionId);
    return deps.db.outbox
      .add({ actionId, kind, recordId, payload, createdAt: deps.now().toISOString() })
      .then(() => undefined);
  });
}

/** The manager who approved this action, wherever the payload keeps it. */
function approverOf(p: ActionPayload): string | null {
  const by = p.kind === 'refund' ? p.refund.approvedBy : p.kind === 'audit' ? p.event.approvedBy : 'approvedBy' in p ? p.approvedBy : null;
  return typeof by === 'string' && by !== '' ? by : null;
}

/** Signs the action with each approver's key when this tablet just saw their PIN (synchronous: it runs inside a Dexie transaction). */
function withProof(deps: Deps, p: ActionPayload, actionId: string): ActionPayload {
  const approver = approverOf(p);
  // A discount nobody else approved is signed by the seller themself.
  const seller = !approver && p.kind === 'sale' && p.sale.summary.manualDiscountSen > 0 ? p.sale.staffId : null;
  const approvalProof = approver ? proofFor(deps, p, actionId, approver) : seller ? proofFor(deps, p, actionId, seller, ownKeyFor) : null;
  const over = p.kind === 'shift' ? p.ordersOverrideBy : undefined;
  const ordersOverrideProof = over ? proofFor(deps, p, actionId, over) : null;
  return { ...p, ...(approvalProof ? { approvalProof } : {}), ...(ordersOverrideProof ? { ordersOverrideProof } : {}) };
}

function proofFor(deps: Deps, p: ActionPayload, actionId: string, approver: string, keyFor = approvalKeyFor): ApprovalProof | null {
  const k = keyFor(deps, approver);
  // Without the shop and device this tablet signs for there is nothing to bind the proof to: sent without one, like no key.
  const scope = approvalScopeFor(deps);
  if (!k || !scope) return null;
  const amount = approvalAmount(p.kind, toServer(p, '').payload);
  return makeApprovalProof(k.key, p.kind, scope, actionId, amount, approver, Number.isFinite(k.at) ? k.at : Date.now());
}
