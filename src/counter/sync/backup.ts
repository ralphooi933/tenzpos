import type {
  Category,
  Item,
  OutboxKind,
  OutboxRow,
  Preorder,
  Settings,
  Shift,
  StockMovementRecord,
  SyncProblem,
  VoucherRecord,
} from '../db/schema';
import type { Campaign, MovementType, Promotion, Variant } from '../../domain';
import type { Deps } from '../services/deps';
import { ValidationError } from '../services/errors';
import { CATEGORY_ORDER_ID, type ActionPayload } from './actions';

export interface BackupFileV1 {
  format: 'tenzpos-tablet-backup';
  version: 1;
  exportedAt: string;
  deviceId: string;
  dbVersion: number;
  outbox: OutboxRow[];
  syncProblems: SyncProblem[];
  /**
   * The CURRENT rows of every shift an outbox row or problem refers to, plus the open shift.
   * Import writes one only when it is missing, and never queues it. Older backup files
   * have none.
   */
  shifts: Shift[];
  /** For reading the file only; import never writes it. */
  catalog: {
    categories: Category[];
    items: Item[];
    variants: Variant[];
    promotions: Promotion[];
    /** Files written before campaigns existed have none. */
    campaigns?: Campaign[];
    vouchers: VoucherRecord[];
    settings: Settings | null;
  };
}

const NOT_BACKUP = 'Not a TenzPOS backup';
export const IMPORT_FIRST = 'Import the backup before making new sales';
/** Larger files are refused before they are read (SyncSettings). */
export const MAX_BACKUP_BYTES = 20 * 1024 * 1024;
const bad = (): ValidationError => new ValidationError(NOT_BACKUP);
const KINDS: readonly OutboxKind[] = ['sale', 'refund', 'stock', 'shift', 'cash', 'preorder', 'catalog_item', 'category_order', 'item_rename', 'member', 'member_topup', 'audit', 'order', 'reservation', 'event'];
const MOVEMENT_TYPES: readonly MovementType[] = [
  'supplier_in', 'baked_in', 'sale', 'refund_return', 'disposal', 'markdown_out', 'markdown_in', 'preorder_collect', 'adjustment',
  'transfer_out', 'transfer_in', 'transfer_return', 'transfer_loss',
];

/** The shift ids a payload refers to. */
function shiftIdsOf(p: ActionPayload): string[] {
  switch (p.kind) {
    case 'sale':
      return [p.sale.shiftId];
    case 'refund':
      return [p.refund.shiftId];
    case 'shift':
      return [p.shift.id];
    case 'cash':
      return [p.movement.shiftId];
    default:
      return [];
  }
}

/** Works while signed out: it reads only the local database. */
export async function exportBackup(deps: Deps): Promise<BackupFileV1> {
  const { db } = deps;
  const tables = [
    db.outbox, db.syncProblems, db.shifts, db.categories, db.items, db.variants, db.promotions, db.campaigns, db.vouchers, db.settings,
  ];
  return db.transaction('r', tables, async () => {
    const [outbox, syncProblems, allShifts, categories, items, variants, promotions, campaigns, vouchers, settings] = await Promise.all([
      db.outbox.orderBy('seq').toArray(),
      db.syncProblems.toArray(),
      db.shifts.toArray(),
      db.categories.toArray(),
      db.items.toArray(),
      db.variants.toArray(),
      db.promotions.toArray(),
      db.campaigns.toArray(),
      db.vouchers.toArray(),
      db.settings.get('settings'),
    ]);
    const wanted = new Set([...outbox, ...syncProblems.map((p) => p.row)].flatMap((r) => shiftIdsOf(r.payload)));
    const shifts = allShifts
      .filter((s) => wanted.has(s.id) || s.closedAt === null)
      .sort((x, y) => (x.openedAt < y.openedAt ? -1 : x.openedAt > y.openedAt ? 1 : 0));
    return {
      format: 'tenzpos-tablet-backup',
      version: 1,
      exportedAt: deps.now().toISOString(),
      deviceId: settings?.deviceId ?? '',
      dbVersion: db.verno,
      outbox,
      syncProblems,
      shifts,
      catalog: { categories, items, variants, promotions, campaigns, vouchers, settings: settings ?? null },
    } satisfies BackupFileV1;
  });
}

/** tenzpos-backup-<deviceId>-<YYYYMMDD-HHmm in Malaysia time>.json */
export function backupFileName(deviceId: string, at: Date): string {
  const d = new Date(at.getTime() + 8 * 3600_000);
  const p = (n: number, w = 2): string => String(n).padStart(w, '0');
  const stamp = `${p(d.getUTCFullYear(), 4)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}`;
  return `tenzpos-backup-${deviceId.replace(/[^A-Za-z0-9_-]/g, '_')}-${stamp}.json`;
}

// ---- Validation: the file is untrusted, down to every nested record. ----

type Rec = Record<string, unknown>;
const isObj = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string' && v !== '';
const isText = (v: unknown): v is string => typeof v === 'string';
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const isSen = (v: unknown): v is number => isInt(v) && v >= 0;
const isTime = (v: unknown): v is string => isStr(v) && !Number.isNaN(Date.parse(v));
const orNull = <V>(check: (v: unknown) => v is V) => (v: unknown): boolean => v === null || check(v);
const oneOf = <V>(list: readonly V[]) => (v: unknown): boolean => list.includes(v as V);
const hasId = (v: unknown): v is Rec & { id: string } => isObj(v) && isStr(v.id);
const listOf = (v: unknown, ok: (x: unknown) => boolean): v is unknown[] => Array.isArray(v) && v.every(ok);

function movementOk(v: unknown): boolean {
  return (
    hasId(v) &&
    isStr(v.variantId) &&
    oneOf(MOVEMENT_TYPES)(v.type) &&
    isInt(v.qty) &&
    orNull(isSen)(v.unitCostSen) &&
    isTime(v.createdAt) &&
    isStr(v.staffId) &&
    orNull(isText)(v.refId) &&
    (v.requestId === undefined || isStr(v.requestId))
  );
}

function shiftOk(v: unknown): boolean {
  return (
    hasId(v) &&
    isTime(v.openedAt) &&
    isStr(v.openedBy) &&
    isSen(v.openingFloatSen) &&
    orNull(isTime)(v.closedAt) &&
    orNull(isStr)(v.closedBy) &&
    orNull(isSen)(v.countedCashSen) &&
    orNull(isInt)(v.expectedCashSen) &&
    (v.version === undefined || (isInt(v.version) && v.version >= 1))
  );
}

function saleOk(v: unknown): v is Rec & { id: string } {
  return (
    hasId(v) &&
    isStr(v.requestId) &&
    isStr(v.receiptNo) &&
    isStr(v.shiftId) &&
    isStr(v.staffId) &&
    isTime(v.createdAt) &&
    oneOf(['counter', 'preorder'])(v.source) &&
    isStr(v.paymentMethod) &&
    orNull(isSen)(v.tenderedSen) &&
    orNull(isSen)(v.changeSen) &&
    (v.paymentRef === undefined || orNull(isText)(v.paymentRef)) &&
    isObj(v.summary) &&
    isSen(v.summary.totalSen) &&
    oneOf(['none', 'provisional', 'confirmed', 'conflict'])(v.voucherStatus) &&
    oneOf(['completed', 'voided'])(v.status)
  );
}

const saleLineOk = (saleId: string) => (v: unknown): boolean =>
  hasId(v) && v.saleId === saleId && isStr(v.variantId) && isInt(v.qty) && v.qty > 0 && isInt(v.lineIndex) && isSen(v.netSen) && isSen(v.sstSen);

const refundLineOk = (v: unknown): boolean =>
  isObj(v) &&
  isStr(v.saleLineId) &&
  isInt(v.qty) &&
  v.qty > 0 &&
  isSen(v.netSen) &&
  isSen(v.sstSen) &&
  isSen(v.costSen) &&
  typeof v.restock === 'boolean';

function refundOk(v: unknown): v is Rec & { id: string } {
  return (
    hasId(v) &&
    isStr(v.requestId) &&
    isStr(v.saleId) &&
    isStr(v.shiftId) &&
    isStr(v.staffId) &&
    isTime(v.createdAt) &&
    isStr(v.method) &&
    typeof v.isVoid === 'boolean' &&
    listOf(v.lines, refundLineOk) &&
    isSen(v.totalBeforeRoundingSen) &&
    isInt(v.roundingAdjustmentSen) &&
    isSen(v.totalSen)
  );
}

const cashOk = (v: unknown): v is Rec & { id: string } =>
  hasId(v) &&
  isStr(v.shiftId) &&
  oneOf(['cash_in', 'cash_out'])(v.kind) &&
  isInt(v.sen) &&
  v.sen > 0 &&
  isStr(v.staffId) &&
  isTime(v.createdAt) &&
  (v.requestId === undefined || isStr(v.requestId));

const preorderLineOk = (v: unknown): boolean => isObj(v) && isStr(v.variantId) && isInt(v.qty) && v.qty > 0;

const preorderOk = (v: unknown): v is Rec & { id: string } =>
  hasId(v) &&
  isText(v.customerName) &&
  isTime(v.pickupAt) &&
  oneOf(['open', 'ready', 'collected', 'cancelled'])(v.status) &&
  listOf(v.lines, preorderLineOk) &&
  (v.saleId === null || isStr(v.saleId)) &&
  (v.frozenLines === undefined || v.frozenLines === null || Array.isArray(v.frozenLines)) &&
  (v.dueSen === undefined || v.dueSen === null || isSen(v.dueSen)) &&
  isInt(v.version) &&
  v.version >= 1 &&
  isTime(v.createdAt) &&
  isTime(v.updatedAt);

/** The root record id of a payload, or null when the payload is malformed for its kind. */
function payloadRoot(kind: OutboxKind, p: Rec): string | null {
  const moves = (): boolean => listOf(p.movements, movementOk);
  switch (kind) {
    case 'sale':
      return saleOk(p.sale) && listOf(p.lines, saleLineOk(p.sale.id)) && moves() ? p.sale.id : null;
    case 'refund':
      return refundOk(p.refund) && moves() ? p.refund.id : null;
    case 'stock':
      return moves() && (p.movements as Rec[]).length > 0 ? (p.movements as { id: string }[])[0]!.id : null;
    case 'shift':
      return shiftOk(p.shift) ? (p.shift as { id: string }).id : null;
    case 'cash':
      return cashOk(p.movement) ? p.movement.id : null;
    case 'preorder':
      return preorderOk(p.preorder) && moves() ? p.preorder.id : null;
    case 'catalog_item':
      return hasId(p.item) && hasId(p.variant) && p.variant.itemId === p.item.id ? p.item.id : null;
    case 'category_order':
      return listOf(p.ids, isStr) && (p.ids as unknown[]).length > 0 ? CATEGORY_ORDER_ID : null;
    case 'audit':
      return isObj(p.event) && isStr(p.event.id) && p.event.id !== '' ? p.event.id : null;
    case 'item_rename':
      return isStr(p.itemId) && p.itemId !== '' && isStr(p.name) && (p.variantId === null || isStr(p.variantId)) ? p.itemId : null;
    case 'member':
      return hasId(p.member) && isStr(p.member.phone) && isStr(p.member.name) ? p.member.id : null;
    case 'event':
      return hasId(p.event) && isStr(p.staffId) && oneOf(['start', 'count', 'end'])(p.op) && Array.isArray(p.counts) ? p.event.id : null;
    case 'reservation':
      return hasId(p.reservation) && isStr(p.staffId) && oneOf(['save', 'seat', 'no_show', 'cancel', 'take', 'settle'])(p.op) ? p.reservation.id : null;
    case 'order':
      return hasId(p.order) && Array.isArray(p.lines) && Array.isArray(p.voids) ? p.order.id : null;
    case 'member_topup':
      return hasId(p.topup) && isStr(p.topup.memberId) && isStr(p.topup.requestId) && isSen(p.topup.amountSen) ? p.topup.id : null;
  }
}

function rowOk(r: unknown): r is OutboxRow {
  if (!isObj(r) || !isStr(r.actionId) || !isTime(r.createdAt) || !isStr(r.recordId)) return false;
  if (typeof r.kind !== 'string' || !KINDS.includes(r.kind as OutboxKind)) return false;
  if (r.seq !== undefined && typeof r.seq !== 'number') return false;
  if (!isObj(r.payload) || r.payload.kind !== r.kind) return false;
  return payloadRoot(r.kind as OutboxKind, r.payload) === r.recordId;
}

/** Treats the file as untrusted: returns it typed, or throws ValidationError('Not a TenzPOS backup'). */
function validate(file: unknown): BackupFileV1 {
  if (!isObj(file) || file.format !== 'tenzpos-tablet-backup' || file.version !== 1) throw bad();
  if (typeof file.deviceId !== 'string' || typeof file.exportedAt !== 'string' || typeof file.dbVersion !== 'number') throw bad();
  if (!Array.isArray(file.outbox) || !Array.isArray(file.syncProblems) || !isObj(file.catalog)) throw bad();
  const c = file.catalog;
  for (const k of ['categories', 'items', 'variants', 'promotions', 'vouchers']) if (!Array.isArray(c[k])) throw bad();
  if (c.campaigns !== undefined && !Array.isArray(c.campaigns)) throw bad();
  if (c.settings !== null && !isObj(c.settings)) throw bad();
  if (file.shifts !== undefined && !listOf(file.shifts, shiftOk)) throw bad();
  const seen = new Set<string>();
  for (const r of file.outbox) {
    if (!rowOk(r) || seen.has(r.actionId)) throw bad();
    seen.add(r.actionId);
  }
  for (const p of file.syncProblems) {
    if (!isObj(p) || !rowOk(p.row) || !isText(p.error) || !isTime(p.at)) throw bad();
  }
  return { ...(file as unknown as BackupFileV1), shifts: (file.shifts as Shift[] | undefined) ?? [] };
}

const receiptNumber = (receiptNo: string): number => {
  const m = /-(\d+)$/.exec(receiptNo);
  return m ? Number(m[1]) : 0;
};

const version = (s: { version?: number }): number => s.version ?? 1;

/** True when snapshot `s` is a later state of the shift than `local`. */
const newerShift = (s: Shift, local: Shift): boolean =>
  version(s) > version(local) || (version(s) === version(local) && local.closedAt === null && s.closedAt !== null);

/**
 * Re-queues the backup's pending actions on this tablet, and restores its sync problems and its
 * current shifts. Idempotent and all-or-nothing; catalog data is never written. Only a backup from
 * this same device is accepted, and only before the tablet has made sales the backup lacks.
 *
 * An action is skipped only when its actionId is already queued. Any other is queued again even
 * when its record is here (the server dedupes by actionId); a shift or pre-order snapshot replaces
 * the local row only when it is newer.
 */
export async function importBackup(deps: Deps, file: unknown): Promise<{ imported: number; skipped: number }> {
  const backup = validate(file);
  const { db } = deps;
  const local = await db.settings.get('settings');
  if (backup.deviceId !== (local?.deviceId ?? '')) throw new ValidationError(`Backup is from device ${backup.deviceId}`);

  // Oldest first: by original seq, then createdAt, then position in the file.
  const rows = backup.outbox
    .map((row, i) => ({ row, i }))
    .sort(
      (a, b) =>
        (a.row.seq ?? Infinity) - (b.row.seq ?? Infinity) ||
        (a.row.createdAt < b.row.createdAt ? -1 : a.row.createdAt > b.row.createdAt ? 1 : 0) ||
        a.i - b.i,
    )
    .map((x) => x.row);
  const allRows = [...rows, ...backup.syncProblems.map((p) => p.row)];
  const fileActions = new Set(allRows.map((r) => r.actionId));
  const fileSales = new Set<string>();
  let maxReceipt = 0;
  for (const r of allRows) {
    if (r.payload.kind !== 'sale') continue;
    fileSales.add(r.payload.sale.id);
    maxReceipt = Math.max(maxReceipt, receiptNumber(r.payload.sale.receiptNo));
  }

  /** Writes the records of one action that are not here yet; shifts and pre-orders only when newer. */
  async function restoreRecords(p: ActionPayload): Promise<void> {
    const movements: StockMovementRecord[] = 'movements' in p ? (p.movements ?? []) : [];
    for (const m of movements) {
      if ((await db.stockMovements.get(m.id)) !== undefined) continue;
      if (m.requestId !== undefined && (await db.stockMovements.where('requestId').equals(m.requestId).count()) > 0) {
        throw new ValidationError(`Movement ${m.id} clashes with an existing request`);
      }
      await db.stockMovements.add(m);
    }
    switch (p.kind) {
      case 'sale':
        if ((await db.sales.get(p.sale.id)) === undefined) {
          if ((await db.sales.where('requestId').equals(p.sale.requestId).count()) > 0) {
            throw new ValidationError(`Sale ${p.sale.id} clashes with an existing request`);
          }
          await db.sales.add(p.sale);
          await db.saleLines.bulkPut(p.lines);
          // The part of a deposit a smaller bill gave back came out of this drawer.
          const back = p.sale.depositReturnedSen ?? 0;
          if (back > 0) {
            await db.depositMoves.put({ id: `${p.sale.id}:excess`, shiftId: p.sale.shiftId, kind: 'refunded', sen: back, method: p.sale.paymentMethod, createdAt: p.sale.createdAt });
          }
        }
        break;
      case 'refund':
        if ((await db.refunds.get(p.refund.id)) === undefined) {
          if ((await db.refunds.where('requestId').equals(p.refund.requestId).count()) > 0) {
            throw new ValidationError(`Refund ${p.refund.id} clashes with an existing request`);
          }
          await db.refunds.add(p.refund);
        }
        break;
      case 'shift': {
        const here = await db.shifts.get(p.shift.id);
        if (here ? newerShift(p.shift, here) : await mayAddShift(p.shift)) await db.shifts.put(p.shift);
        break;
      }
      case 'cash':
        if ((await db.cashMovements.get(p.movement.id)) === undefined) {
          const rid = p.movement.requestId;
          if (rid !== undefined && (await db.cashMovements.where('requestId').equals(rid).count()) > 0) {
            throw new ValidationError(`Cash movement ${p.movement.id} clashes with an existing request`);
          }
          await db.cashMovements.add(p.movement);
        }
        break;
      case 'preorder': {
        const here: Preorder | undefined = await db.preorders.get(p.preorder.id);
        if (!here || p.preorder.version > here.version) await db.preorders.put(p.preorder);
        break;
      }
      case 'catalog_item':
        // Insert-only, like the server: a row already here (pulled back since) is left alone.
        if ((await db.items.get(p.item.id)) === undefined) await db.items.add(p.item);
        if ((await db.variants.get(p.variant.id)) === undefined) await db.variants.add(p.variant);
        break;
      case 'member':
        // Insert-only: a member already here (pulled back since, or a phone taken) is left alone.
        if ((await db.members.get(p.member.id)) === undefined && (await db.members.filter((m) => m.phone === p.member.phone).count()) === 0) {
          await db.members.add(p.member);
        }
        break;
      case 'member_topup':
        if ((await db.memberTopups.get(p.topup.id)) === undefined && (await db.memberTopups.where('requestId').equals(p.topup.requestId).count()) === 0) {
          await db.memberTopups.add(p.topup);
        }
        break;
      case 'stock':
      case 'category_order': // catalog data is never written by an import; the order is re-sent
      case 'item_rename': // likewise: the rename is re-sent
      case 'audit': // an event with no record of its own
      case 'order': // the order is read back from the server once re-sent
        break;
      case 'event':
        // The event goes back as the tablet had it (its counts come back with the pull once re-sent).
        if ((await db.events.get(p.event.id)) === undefined) await db.events.add(p.event);
        break;
      case 'reservation': {
        // The bookings are pulled again; what moved in this tablet's drawer is only known here.
        const d = p.deposit;
        const s = p.settle;
        if (d) await db.depositMoves.put({ id: `${d.id}:taken`, shiftId: d.shiftId, kind: 'taken', sen: d.sen, method: d.method, createdAt: d.createdAt });
        if (s?.kind === 'refund' && s.shiftId) {
          await db.depositMoves.put({ id: `${s.id}:refunded`, shiftId: s.shiftId, kind: 'refunded', sen: s.sen, method: s.method, createdAt: s.createdAt });
        }
        break;
      }
    }
  }

  /** A missing shift may be added unless it is open while another shift is open here. */
  async function mayAddShift(s: Shift): Promise<boolean> {
    if (s.closedAt !== null) return true;
    return (await db.shifts.filter((x) => x.closedAt === null && x.id !== s.id).count()) === 0;
  }

  const tables = [
    db.outbox, db.syncProblems, db.sales, db.saleLines, db.stockMovements, db.refunds, db.shifts, db.cashMovements,
    db.preorders, db.items, db.variants, db.meta, db.members, db.memberTopups, db.depositMoves, db.events,
  ];
  return db.transaction('rw', tables, async () => {
    // A tablet that has moved on since the backup (new actions, or new sales whose receipt
    // numbers the backup also used) would mix the two: the backup goes in first.
    const strangers = await db.outbox.filter((r) => !fileActions.has(r.actionId)).count();
    const clashing = await db.sales
      .filter((s) => !fileSales.has(s.id) && receiptNumber(s.receiptNo) <= maxReceipt)
      .count();
    if (strangers > 0 || clashing > 0) throw new ValidationError(IMPORT_FIRST);

    // Current shift rows first: a snapshot below then replaces one only when it is newer, so the
    // current row wins. A shift already here is left alone (it may be closed since), and an open
    // one never becomes a second open shift.
    for (const s of backup.shifts) {
      if ((await db.shifts.get(s.id)) === undefined && (await mayAddShift(s))) await db.shifts.add(s);
    }

    let imported = 0;
    let skipped = 0;
    for (const row of rows) {
      if ((await db.outbox.where('actionId').equals(row.actionId).count()) > 0) {
        skipped++;
        continue;
      }
      await restoreRecords(row.payload);
      const { seq: _seq, ...rest } = row;
      await db.outbox.add(rest);
      imported++;
    }

    // Problems come back as problems (with their records), once each; an action queued again
    // is not also a problem.
    for (const p of backup.syncProblems) {
      const id = p.row.actionId;
      if ((await db.outbox.where('actionId').equals(id).count()) > 0) continue;
      if ((await db.syncProblems.filter((x) => x.row.actionId === id).count()) > 0) continue;
      await restoreRecords(p.row.payload);
      const { seq: _seq, ...row } = p.row;
      await db.syncProblems.add({ row, error: p.error, at: p.at });
    }

    // Never hand out a receipt number the backup already used.
    const prev = (await db.meta.get('receiptSeq'))?.value;
    const base = typeof prev === 'number' ? prev : 0;
    if (maxReceipt > base) await db.meta.put({ key: 'receiptSeq', value: maxReceipt });
    return { imported, skipped };
  });
}
