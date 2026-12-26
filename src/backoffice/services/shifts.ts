import { cashDifference, expectedCash, mytDayBoundsUtc, type CashEvent, type Sen } from '../../domain';
import { ValidationError } from '../../counter/services/errors';
import { toCamel } from '../../counter/sync/mapping';
import { GatewayError, selectAll, type Filter, type Row } from '../data/gateway';
import type { BoDeps } from '../deps';
import { mytDayStart } from '../format';
import { loadPaymentTypes } from './paymentTypes';
import type { ShiftRow as DashboardShiftRow } from './dashboard';

/** A shift as the review shows it: the dashboard's row plus the compare-and-swap version and last editor. */
export interface ShiftRow extends DashboardShiftRow {
  version: number;
  editedBy: string | null;
}

export interface ShiftEdit {
  id: number;
  shiftId: string;
  at: string;
  source: 'back_office' | 'device';
  editedBy: string | null;
  reason: string | null;
  oldFloatSen: number;
  newFloatSen: number;
  oldCountedSen: number | null;
  newCountedSen: number | null;
  oldExpectedSen: number | null;
  newExpectedSen: number | null;
}

export interface ShiftCashEvent {
  at: string;
  kind: CashEvent['kind'];
  sen: Sen;
  /** What it was: a receipt number, or the reason given for a cash movement. */
  note: string;
}

export interface ShiftReview {
  shift: ShiftRow;
  cashEvents: ShiftCashEvent[];
  /** The float with every cash event applied, worked out here from the rows rather than trusted from the tablet. */
  recomputedExpectedSen: number;
  storedExpectedSen: number | null;
  /** Counted minus the recomputed expected cash; negative is short. Null for an open or uncounted shift. */
  differenceSen: number | null;
  /** Recomputed minus stored expected cash; non-zero means the tablet's figure disagrees. Null when none is stored. */
  storedMismatchSen: number | null;
  edits: ShiftEdit[];
  open: boolean;
}

export type ShiftEditOutcome = { status: 'ok' } | { status: 'conflict'; server: ShiftRow };

const REASONS: Record<string, string> = {
  'approver not owner': 'That staff member is not an active owner',
  'reason required': 'Enter a reason',
  'shift open': 'An open shift cannot be edited; wait until the tablet closes it',
  'unknown shift': 'This shift no longer exists; reload',
  'nothing to change': 'Nothing changed: enter a different amount',
  'bad amount': 'Amounts must be whole sen, 0 or more',
  'bad payload': 'The edit is not valid; reload and try again',
};

const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const nullableNum = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const nullableText = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const iso = (v: unknown): string => {
  const d = new Date(v as string);
  return Number.isNaN(d.getTime()) ? text(v) : d.toISOString();
};
const nullableIso = (v: unknown): string | null => (v === null || v === undefined ? null : iso(v));

function shiftRow(r: Row): ShiftRow {
  const c = toCamel(r);
  return {
    id: text(c.id), deviceId: text(c.deviceId), openedAt: iso(c.openedAt), openedBy: text(c.openedBy),
    openingFloatSen: num(c.openingFloatSen), closedAt: nullableIso(c.closedAt), closedBy: nullableText(c.closedBy),
    countedCashSen: nullableNum(c.countedCashSen), expectedCashSen: nullableNum(c.expectedCashSen),
    version: num(c.version), editedBy: nullableText(c.editedBy),
    ...(typeof c.outletId === 'string' ? { outletId: c.outletId } : {}),
  };
}

function editRow(r: Row): ShiftEdit {
  const c = toCamel(r);
  return {
    id: num(c.id), shiftId: text(c.shiftId), at: iso(c.at), source: c.source === 'device' ? 'device' : 'back_office',
    editedBy: nullableText(c.editedBy), reason: nullableText(c.reason),
    oldFloatSen: num(c.oldFloatSen), newFloatSen: num(c.newFloatSen),
    oldCountedSen: nullableNum(c.oldCountedSen), newCountedSen: nullableNum(c.newCountedSen),
    oldExpectedSen: nullableNum(c.oldExpectedSen), newExpectedSen: nullableNum(c.newExpectedSen),
  };
}

/** Shifts opened on MYT days `from` to `to` (inclusive), newest first. */
export async function listShifts(deps: BoDeps, f: { from?: string; to?: string; outletId?: string | null }): Promise<ShiftRow[]> {
  const filters: Filter[] = [];
  if (f.outletId) filters.push({ col: 'outlet_id', op: 'eq', value: f.outletId });
  if (f.from) {
    if (mytDayStart(f.from) === null) throw new ValidationError('From date is not a real date');
    filters.push({ col: 'opened_at', op: 'gte', value: mytDayBoundsUtc(f.from).startUtc });
  }
  if (f.to) {
    if (mytDayStart(f.to) === null) throw new ValidationError('To date is not a real date');
    filters.push({ col: 'opened_at', op: 'lt', value: mytDayBoundsUtc(f.to).endUtc });
  }
  if (f.from && f.to && f.to < f.from) throw new ValidationError('The to date is before the from date');
  const rows = await selectAll(deps.gw, 'shifts', { filters, order: [{ col: 'opened_at', desc: true }, { col: 'id', desc: true }] });
  return rows.map(shiftRow);
}

/**
 * One shift with the cash events that make up its drawer. Completed or voided sales paid in cash
 * count as cash sales (a void is also a cash refund), pre-order payments as pre-order payments,
 * cash refunds by shift, and cash in and out as entered. A stored figure that differs from the
 * recomputed one is reported, not hidden.
 */
export async function loadShiftReview(deps: BoDeps, id: string): Promise<ShiftReview> {
  const [row] = await deps.gw.select('shifts', { filters: [{ col: 'id', op: 'eq', value: id }], limit: 1 });
  if (!row) throw new ValidationError('Shift not found');
  const shift = shiftRow(row);
  const byShift: Filter = { col: 'shift_id', op: 'eq', value: id };
  // Every payment type of the cash kind counts in the drawer, not only the one called 'cash'.
  const cashIds = [...new Set(['cash', ...(await loadPaymentTypes(deps)).filter((t) => t.kind === 'cash').map((t) => t.id)])];

  const [sales, refunds, moves, depositRows, editRows] = await Promise.all([
    selectAll(deps.gw, 'sales', {
      filters: [byShift, { col: 'payment_method', op: 'in', value: cashIds }],
      order: [{ col: 'created_at' }, { col: 'id' }],
    }),
    selectAll(deps.gw, 'refunds', {
      filters: [byShift, { col: 'method', op: 'in', value: cashIds }],
      order: [{ col: 'created_at' }, { col: 'id' }],
    }),
    selectAll(deps.gw, 'cash_movements', { filters: [byShift], order: [{ col: 'created_at' }, { col: 'id' }] }),
    // Deposit movements are read through a function (the tables have no direct read).
    deps.gw.rpc<Row[]>('bo_shift_deposits', { p_shift: id }),
    selectAll(deps.gw, 'shift_edits', { filters: [byShift], order: [{ col: 'id' }] }),
  ]);
  const deposits = depositRows.filter((d) => cashIds.includes(text(d.method)) && (d.kind === 'taken' || d.kind === 'refunded'));

  const events: ShiftCashEvent[] = [];
  for (const s of sales) {
    if (s.status !== 'completed' && s.status !== 'voided') continue;
    events.push({
      at: iso(s.created_at),
      kind: s.source === 'preorder' ? 'cash_preorder_payment' : 'cash_sale',
      // The part a reservation deposit paid was counted when the deposit was taken.
      sen: num(s.total_sen) - num(s.deposit_sen ?? 0),
      note: text(s.receipt_no),
    });
  }
  for (const r of refunds) {
    events.push({ at: iso(r.created_at), kind: 'cash_refund', sen: num(r.total_sen), note: r.is_void === true ? 'Void' : text(r.reason) });
  }
  for (const d of deposits) {
    const taken = d.kind === 'taken';
    events.push({ at: iso(d.created_at), kind: taken ? 'cash_deposit' : 'cash_deposit_refund', sen: num(d.sen), note: taken ? 'Deposit' : 'Deposit refund' });
  }
  for (const m of moves) {
    events.push({ at: iso(m.created_at), kind: m.kind === 'cash_out' ? 'cash_out' : 'cash_in', sen: num(m.sen), note: text(m.reason) });
  }
  events.sort((a, b) => a.at.localeCompare(b.at));

  const asEvent = (e: ShiftCashEvent): CashEvent =>
    e.kind === 'cash_in' || e.kind === 'cash_out' || e.kind === 'cash_deposit' || e.kind === 'cash_deposit_refund'
      ? { kind: e.kind, sen: e.sen }
      : { kind: e.kind, roundedTotalSen: e.sen };
  const recomputed = expectedCash(shift.openingFloatSen, events.map(asEvent));
  const open = shift.closedAt === null;
  return {
    shift,
    cashEvents: events,
    recomputedExpectedSen: recomputed,
    storedExpectedSen: shift.expectedCashSen,
    differenceSen: !open && shift.countedCashSen !== null ? cashDifference(shift.countedCashSen, recomputed) : null,
    storedMismatchSen: shift.expectedCashSen === null ? null : recomputed - shift.expectedCashSen,
    edits: editRows.map(editRow),
    open,
  };
}

const wholeSen = (n: number): boolean => Number.isSafeInteger(n) && n >= 0 && n <= 2_147_483_647;

/**
 * An owner's correction to a shift's opening float or counted cash (counted cash only once the shift
 * is closed). `baseVersion` is the version the owner saw: if the tablet or another edit has moved
 * the shift on, nothing is written and the server's row comes back as a conflict.
 */
export async function editShift(
  deps: BoDeps,
  a: { shiftId: string; baseVersion: number; staffId: string; reason: string; openingFloatSen?: Sen; countedCashSen?: Sen },
): Promise<ShiftEditOutcome> {
  const reason = a.reason.trim();
  if (reason === '') throw new ValidationError(REASONS['reason required']!);
  if (a.staffId === '') throw new ValidationError('There is no active owner to record the edit under');
  if (a.openingFloatSen === undefined && a.countedCashSen === undefined) {
    throw new ValidationError('Change the opening float or the counted cash');
  }
  for (const v of [a.openingFloatSen, a.countedCashSen]) {
    if (v !== undefined && !wholeSen(v)) throw new ValidationError(REASONS['bad amount']!);
  }
  const payload: Record<string, unknown> = {
    shift_id: a.shiftId,
    base_version: a.baseVersion,
    edited_by: a.staffId,
    reason,
  };
  if (a.openingFloatSen !== undefined) payload.opening_float_sen = a.openingFloatSen;
  if (a.countedCashSen !== undefined) payload.counted_cash_sen = a.countedCashSen;
  try {
    const res = await deps.gw.rpc<{ status: string; server?: Row }>('bo_edit_shift', { p: payload });
    if (res.status === 'conflict' && res.server) return { status: 'conflict', server: shiftRow(res.server) };
    return { status: 'ok' };
  } catch (e) {
    if (e instanceof GatewayError && e.kind === 'rejected') throw new ValidationError(REASONS[e.reason] ?? e.reason);
    throw e;
  }
}
