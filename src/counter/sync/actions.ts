import type { ApprovalProof } from './approval';
import Dexie, { type PromiseExtended, type Table } from 'dexie';
import type { LineVoid, Variant } from '../../domain';
import type { EventRecord } from '../../domain/events';
import type {
  CashMovement,
  AuditEvent,
  Item,
  LocalOrderLine,
  Member,
  MemberTopup,
  OutboxKind,
  OutboxRow,
  PosDb,
  Preorder,
  Refund,
  Sale,
  SaleLine,
  Shift,
  StockMovementRecord,
} from '../db/schema';
import { ValidationError } from '../services/errors';
import type { KitchenTicket } from '../services/kitchen';

/** The recordId of every category_order action: it has no root record. */
export const CATEGORY_ORDER_ID = 'category_order';

/**
 * The snapshot of one business action, stored on its outbox row and pushed as is. `approvalProof` shows that a manager
 * entered their PIN for it, added when it is queued (see approval.ts); `ordersOverrideProof` (shift only) is the same
 * for the manager who allowed closing over unpaid tables.
 */
export type ActionPayload = ActionBody & { approvalProof?: ApprovalProof; ordersOverrideProof?: ApprovalProof };
type ActionBody =
  // approvedBy (sale, stock, shift, cash, preorder): the staff id of the manager whose permission allowed what the cashier's own role did not
  | { kind: 'sale'; sale: Sale; lines: SaleLine[]; movements: StockMovementRecord[]; approvedBy?: string; tickets?: KitchenTicket[] } // Collect & pay: + the order's collect movements
  // openOrderId (a void only, not sent): the table order whose payment it takes back
  | { kind: 'refund'; refund: Refund; movements: StockMovementRecord[]; openOrderId?: string }
  | { kind: 'stock'; movements: StockMovementRecord[]; approvedBy?: string } // 1 row, or 2 for a mark-down
  | { kind: 'shift'; shift: Shift; approvedBy?: string; ordersOverrideBy?: string }
  // a round added to (or voids on) a table order: the whole action is merged in by queueOutbox
  | { kind: 'order'; order: OrderHead; lines: LocalOrderLine[]; voids: Array<LineVoid & { approvedBy?: string }>; tickets?: KitchenTicket[] }
  | { kind: 'cash'; movement: CashMovement; approvedBy?: string }
  | { kind: 'preorder'; preorder: Preorder; movements: StockMovementRecord[]; approvedBy?: string } // collect movements, refId = preorder.id
  | { kind: 'catalog_item'; item: Item; variant: Variant; approvedBy?: string } // an item added on the counter, with its one default variant and the owner (staff id) who approved it
  | { kind: 'category_order'; ids: string[] } // the Sell categories, first to last
  | { kind: 'item_rename'; itemId: string; name: string; variantId: string | null; approvedBy?: string } // the new item name, the default variant renamed with it (or null), and the owner (staff id) who approved
  | { kind: 'member'; member: Member } // a member quick-added (or edited) on the counter
  | { kind: 'member_topup'; topup: MemberTopup } // a store-credit top-up taken on the counter
  | { kind: 'audit'; event: AuditEvent } // a tablet-only event for the audit log (drawer opened, line voided, receipt reprinted)
  | ReservationAction
  | EventAction;

/** Starting an event, saying what was brought, or ending it. The event is the tablet's copy at that moment. */
export interface EventAction {
  kind: 'event';
  op: 'start' | 'count' | 'end';
  staffId: string;
  event: EventRecord;
  counts: Array<{ variantId: string; brought: number }>;
  /** Start from this earlier event's menu. */
  copyFrom?: string;
  /** This tablet's own ledger rows for the counts. Never sent (the server works out its own); kept for a restored backup. */
  movements?: StockMovementRecord[];
  approvedBy?: string;
}

/** One step on a reservation: saved, seated, no-show, cancelled, a deposit taken, or a deposit refunded or kept. */
export interface ReservationAction {
  kind: 'reservation';
  op: 'save' | 'seat' | 'no_show' | 'cancel' | 'take' | 'settle';
  staffId: string;
  at: string;
  reservation: {
    id: string; deviceId: string; createdAt: string; tableId?: string | null; name?: string;
    /** Only on a save that typed one: never stored on the tablet. */
    phone?: string; partySize?: number; at?: string; note?: string;
  };
  deposit?: {
    id: string; deviceId: string; sen: number; method: string; paymentRef: string | null; receiptNo: string; shiftId: string; createdAt: string;
  };
  settle?: { id: string; deviceId: string; kind: 'refund' | 'forfeit'; sen: number; method: string; shiftId: string | null; createdAt: string };
  approvedBy?: string;
}


export interface OrderHead {
  id: string;
  tableId: string;
  openedBy: string;
  createdAt: string;
  deviceId: string;
}

/** The tables buildAction reads. A PosDb fits, and so do the tables of a Dexie upgrade transaction. */
export type ActionTables = Pick<
  PosDb,
  'sales' | 'saleLines' | 'stockMovements' | 'refunds' | 'shifts' | 'cashMovements' | 'preorders' | 'items' | 'variants' | 'members' | 'memberTopups' | 'events'
>;

/** Tables a transaction that calls queueOutbox must include, besides the ones it writes. */
export function actionTables(db: PosDb) {
  return [db.sales, db.saleLines, db.stockMovements, db.refunds, db.shifts, db.cashMovements, db.preorders, db.items, db.variants, db.paymentTypes, db.outbox, db.members, db.memberTopups, db.depositMoves, db.events, db.eventItems, db.syncProblems];
}

const missing = (): ValidationError => new ValidationError('outbox record missing');

const byCreatedThenId = (a: StockMovementRecord, b: StockMovementRecord): number =>
  a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/*
 * buildAction runs as the last step of deeply nested service calls inside a Dexie transaction.
 * Each extra native async function in that chain costs Dexie a zone hop, and too many of them let
 * the transaction commit early (PrematureCommitError). So these helpers chain Dexie promises
 * (.then) instead of being async functions.
 */

/** Movements of the given types that point at `refId`, found through the variantId index. */
function childMovements(
  db: ActionTables,
  variantIds: string[],
  refId: string,
  types: StockMovementRecord['type'][],
): PromiseExtended<StockMovementRecord[]> {
  if (variantIds.length === 0) return Dexie.Promise.resolve([]);
  return db.stockMovements
    .where('variantId')
    .anyOf([...new Set(variantIds)])
    .filter((m) => m.refId === refId && types.includes(m.type))
    .toArray()
    .then((rows) => rows.sort(byCreatedThenId));
}

/**
 * The other half of a mark-down: by `<requestId>:in` (or the reverse), or, for rows written before
 * schema version 2 (no requestId), the opposite row with the same createdAt, cost and size.
 */
function markdownPartner(db: ActionTables, m: StockMovementRecord): PromiseExtended<StockMovementRecord | undefined> {
  const out = m.type === 'markdown_out';
  if (m.requestId !== undefined) {
    const key = out ? `${m.requestId}:in` : m.requestId.replace(/:in$/, '');
    return db.stockMovements.where('requestId').equals(key).first();
  }
  return db.stockMovements
    .where('createdAt')
    .equals(m.createdAt)
    .filter(
      (x) =>
        x.type === (out ? 'markdown_in' : 'markdown_out') &&
        x.requestId === undefined &&
        x.qty === -m.qty &&
        x.unitCostSen === m.unitCostSen,
    )
    .first();
}

function found<R>(record: R | undefined): R {
  if (record === undefined) throw missing();
  return record;
}

/**
 * Builds the snapshot of one action from its root record. Call inside the action's own transaction
 * (it must see the records just written). Rejects with ValidationError('outbox record missing') if
 * the root record is gone.
 */
export function buildAction(db: ActionTables, row: Pick<OutboxRow, 'kind' | 'recordId'>): PromiseExtended<ActionPayload> {
  const id = row.recordId;
  switch (row.kind) {
    case 'sale':
      return db.sales.get(id).then((s) => {
        const sale = found(s);
        return db.saleLines
          .where('saleId')
          .equals(id)
          .toArray()
          .then((lines) => {
            lines.sort((a, b) => a.lineIndex - b.lineIndex);
            const variantIds = lines.map((l) => l.variantId);
            return childMovements(db, variantIds, id, ['sale'])
              .then((own) =>
                // Collect & pay: the sale also carries the order's collect movements (one set,
                // written in the same transaction), which the server settles with the order.
                sale.source === 'preorder' && sale.preorderId !== null
                  ? childMovements(db, variantIds, sale.preorderId, ['preorder_collect']).then((collect) => [...own, ...collect])
                  : own,
              )
              .then((movements): ActionPayload => ({ kind: 'sale', sale, lines, movements }));
          });
      });
    case 'refund':
      return db.refunds.get(id).then((r) => {
        const refund = found(r);
        return db.saleLines
          .bulkGet(refund.lines.map((l) => l.saleLineId))
          .then((saleLines) =>
            childMovements(db, saleLines.flatMap((l) => (l ? [l.variantId] : [])), id, ['refund_return', 'disposal']),
          )
          .then((movements): ActionPayload => ({ kind: 'refund', refund, movements }));
      });
    case 'stock':
      return db.stockMovements.get(id).then((m) => {
        const root = found(m);
        if (root.type !== 'markdown_out') return { kind: 'stock', movements: [root] } as ActionPayload;
        return markdownPartner(db, root).then(
          (pair): ActionPayload => ({ kind: 'stock', movements: pair ? [root, pair] : [root] }),
        );
      });
    case 'shift':
      return db.shifts.get(id).then((s): ActionPayload => ({ kind: 'shift', shift: found(s) }));
    case 'cash':
      return db.cashMovements.get(id).then((m): ActionPayload => ({ kind: 'cash', movement: found(m) }));
    case 'preorder':
      return db.preorders.get(id).then((p) => {
        const preorder = found(p);
        return childMovements(db, preorder.lines.map((l) => l.variantId), id, ['preorder_collect']).then(
          (movements): ActionPayload => ({ kind: 'preorder', preorder, movements }),
        );
      });
    case 'event':
      // The step is the action itself (queueOutbox merges it in); the event row is read for its latest form.
      return db.events.get(id).then((e): ActionPayload => ({ kind: 'event', op: 'start', staffId: '', event: found(e), counts: [] }));
    case 'reservation':
      // Nothing to rebuild from: the step is the action itself (queueOutbox merges it in).
      return Dexie.Promise.resolve({ kind: 'reservation' } as ActionPayload);
    case 'order':
      // Nothing to rebuild from: the round is the action itself (queueOutbox merges it in).
      return Dexie.Promise.resolve<ActionPayload>({
        kind: 'order', order: { id, tableId: '', openedBy: '', createdAt: '', deviceId: '' }, lines: [], voids: [],
      });
    case 'catalog_item':
      return db.items.get(id).then((i) => {
        const item = found(i);
        return db.variants
          .filter((x) => x.itemId === id)
          .first()
          .then((v): ActionPayload => ({ kind: 'catalog_item', item, variant: found(v) }));
      });
    case 'category_order':
      // Nothing to rebuild from: the ids are the action itself (queueOutbox merges them in).
      return Dexie.Promise.resolve<ActionPayload>({ kind: 'category_order', ids: [] });
    case 'audit':
      // Nothing to rebuild from: the event is the action itself (queueOutbox merges it in).
      return Dexie.Promise.resolve<ActionPayload>({
        kind: 'audit',
        event: { id: '', kind: 'drawer_open', staffId: '', at: '', detail: {} },
      });
    case 'item_rename':
      // The item's current name; the variant and the approver are merged in by queueOutbox.
      return db.items.get(id).then((i): ActionPayload => ({ kind: 'item_rename', itemId: id, name: found(i).name, variantId: null }));
    case 'member':
      return db.members.get(id).then((m): ActionPayload => ({ kind: 'member', member: found(m) }));
    case 'member_topup':
      return db.memberTopups.get(id).then((t): ActionPayload => ({ kind: 'member_topup', topup: found(t) }));
  }
}

/** A version 2 outbox row: one per touched record. */
interface LegacyOutboxRow {
  seq?: number;
  table: string;
  recordId: string;
  createdAt: string;
}

type Target = { kind: OutboxKind; recordId: string };

const ROOT_STOCK: ReadonlyArray<StockMovementRecord['type']> = ['supplier_in', 'baked_in', 'disposal', 'markdown_out'];

/** The action a version 2 outbox row belongs to, or null when it has none (or its record is gone). */
async function legacyTarget(db: ActionTables, r: LegacyOutboxRow): Promise<Target | null> {
  const recordId = r.recordId;
  switch (r.table) {
    case 'sales':
      return { kind: 'sale', recordId };
    case 'refunds':
      return { kind: 'refund', recordId };
    case 'shifts':
      return { kind: 'shift', recordId };
    case 'cashMovements':
      return { kind: 'cash', recordId };
    case 'preorders':
      return { kind: 'preorder', recordId };
    case 'saleLines': {
      const line = await db.saleLines.get(recordId);
      return line ? { kind: 'sale', recordId: line.saleId } : null;
    }
    case 'stockMovements': {
      const m = await db.stockMovements.get(recordId);
      if (!m) return null;
      if (m.refId !== null) {
        if (m.type === 'sale') return { kind: 'sale', recordId: m.refId };
        if (m.type === 'refund_return' || m.type === 'disposal') return { kind: 'refund', recordId: m.refId };
        if (m.type === 'preorder_collect') return { kind: 'preorder', recordId: m.refId };
      }
      if (ROOT_STOCK.includes(m.type)) return { kind: 'stock', recordId: m.id };
      if (m.type === 'markdown_in') {
        const root = await markdownPartner(db, m);
        return root ? { kind: 'stock', recordId: root.id } : null;
      }
      return null;
    }
    default:
      return null; // variants: the cost travels in the stock action
  }
}

/**
 * The version 2 → 3 outbox conversion, run inside the Dexie upgrade transaction. Each old row maps
 * to its action; duplicates collapse to the lowest seq (the snapshot carries the latest state), and
 * a child whose parent row is missing still produces the parent action. Every action gets a new
 * actionId and a payload built now.
 */
export async function upgradeOutboxToV3(
  table: (name: string) => Table<unknown, unknown>,
  newId: () => string,
): Promise<void> {
  const db = {
    sales: table('sales'),
    saleLines: table('saleLines'),
    stockMovements: table('stockMovements'),
    refunds: table('refunds'),
    shifts: table('shifts'),
    cashMovements: table('cashMovements'),
    preorders: table('preorders'),
    items: table('items'),
    variants: table('variants'),
  } as unknown as ActionTables;
  const outbox = table('outbox') as unknown as Table<LegacyOutboxRow | OutboxRow, number>;
  const old = (await outbox.toArray()) as LegacyOutboxRow[]; // primary-key (seq) order

  const actions = new Map<string, Target & { createdAt: string }>();
  for (const r of old) {
    const target = await legacyTarget(db, r);
    if (!target) continue;
    const key = `${target.kind}:${target.recordId}`;
    if (!actions.has(key)) actions.set(key, { ...target, createdAt: r.createdAt });
  }

  await outbox.clear();
  for (const a of actions.values()) {
    let payload: ActionPayload;
    try {
      payload = await buildAction(db, a);
    } catch (e) {
      if (!(e instanceof ValidationError)) throw e;
      // Root record gone: nothing left to send. Say so rather than failing the database open.
      console.warn(`outbox upgrade: dropped ${a.kind} ${a.recordId}, its record is missing`);
      continue;
    }
    const row: OutboxRow = { actionId: newId(), kind: a.kind, recordId: a.recordId, payload, createdAt: a.createdAt };
    await outbox.add(row);
  }
}
