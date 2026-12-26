import {
  DEFAULT_RESERVATION_SETTINGS, maskMyPhone, normalizeMyPhone, toMyt, type DepositSlipInput, type ReservationSettings, type Sen,
} from '../../domain';
import type { LocalDeposit, LocalReservation } from '../db/schema';
import { actionTables, type ReservationAction } from '../sync/actions';
import { toCamel } from '../sync/mapping';
import type { SyncTransport } from '../sync/transport';
import type { Deps } from './deps';
import { NoOpenShiftError, ValidationError } from './errors';
import { queueOutbox } from './outbox';
import { findPaymentType } from './paymentTypes';
import { cleanPaymentRef } from './sales';
import { getOpenShift } from './shift';

/*
 * The tablet's side of reservations and deposits (server: supabase/migrations/20261224700000_reservations_deposits.sql).
 * Every step is queued and works offline; the server settles each deposit once and flags what two tablets did at once.
 */

export const RESERVATION_SETTINGS_META = 'reservationSettings';
/** How far ahead a tablet holds bookings, and so how far ahead it can make them. */
export const RESERVATION_DAYS = 7;

type Row = Record<string, unknown>;
const iso = (v: unknown): string => new Date(String(v)).toISOString();

/** Ids of the reservations with something still waiting to be sent: the tablet's copy of those is newer than the server's. */
async function pendingIds(deps: Deps): Promise<Set<string>> {
  const ids = new Set<string>();
  for (const { payload } of await deps.db.outbox.toArray()) {
    if (payload.kind === 'reservation') ids.add(payload.reservation.id);
    if (payload.kind === 'sale' && payload.sale.reservationId) ids.add(payload.sale.reservationId);
  }
  return ids;
}

/** Keeps what a pull said about this outlet's reservations. `undefined`: the shop does not use them. */
export async function storeReservations(deps: Deps, raw: unknown): Promise<void> {
  if (raw === undefined) return;
  const { db } = deps;
  const data = raw as { settings?: Row; rows?: Row[] };
  const read = (r: Row): LocalReservation => {
    const c = toCamel(r) as unknown as LocalReservation;
    return {
      id: c.id, tableId: c.tableId ?? null, name: c.name, phoneMask: c.phoneMask ?? null, partySize: c.partySize,
      at: iso(c.at), note: c.note ?? '', status: c.status, createdAt: iso(c.createdAt),
      deposits: ((r.deposits ?? []) as Row[]).map((d) => {
        const x = toCamel(d) as unknown as LocalDeposit;
        return { id: x.id, sen: x.sen, method: x.method, status: x.status, receiptNo: x.receiptNo, takenAt: iso(x.takenAt) };
      }),
    };
  };
  // A row that cannot be read is left out: it must not stop the whole pull.
  const rows = (data.rows ?? []).flatMap((r) => {
    try {
      return [read(r)];
    } catch {
      console.warn('A reservation could not be read and was left out', r.id);
      return [];
    }
  });
  await db.transaction('rw', [db.reservations, db.outbox, db.meta], async () => {
    const pending = await pendingIds(deps);
    const keys = await db.reservations.toCollection().primaryKeys();
    await db.reservations.bulkDelete(keys.filter((id) => !pending.has(id)));
    await db.reservations.bulkPut(rows.filter((r) => !pending.has(r.id)));
    const s = data.settings ?? {};
    await db.meta.put({ key: RESERVATION_SETTINGS_META, value: toCamel(s) });
  });
}

export async function reservationSettings(deps: Deps): Promise<ReservationSettings> {
  const v = (await deps.db.meta.get(RESERVATION_SETTINGS_META))?.value as Partial<ReservationSettings> | undefined;
  return { ...DEFAULT_RESERVATION_SETTINGS, ...v };
}

export async function listReservations(deps: Deps): Promise<LocalReservation[]> {
  const rows = await deps.db.reservations.toArray();
  return rows.sort((a, b) => a.at.localeCompare(b.at) || a.name.localeCompare(b.name));
}

/** The deposits that may come off a bill now: held, on a party that has been seated. */
export async function heldDeposits(deps: Deps): Promise<Array<{ reservation: LocalReservation; deposit: LocalDeposit }>> {
  return (await listReservations(deps))
    .filter((r) => r.status === 'seated')
    .flatMap((reservation) => reservation.deposits.filter((d) => d.status === 'held').map((deposit) => ({ reservation, deposit })));
}

const stores = (deps: Deps) => {
  const { db } = deps;
  return [...actionTables(db), db.reservations, db.meta, db.settings];
};

async function deviceId(deps: Deps): Promise<string> {
  const s = await deps.db.settings.get('settings');
  if (!s) throw new Error('Settings are missing');
  return s.deviceId;
}

async function load(deps: Deps, id: string): Promise<LocalReservation> {
  const r = await deps.db.reservations.get(id);
  if (!r) throw new ValidationError('That reservation is no longer on this tablet');
  return r;
}

type Step = Omit<ReservationAction, 'kind' | 'at' | 'reservation'> & { reservation?: Partial<ReservationAction['reservation']> };

/** Queues one step. Call inside a transaction over stores(deps), as its last write. */
function queueStep(deps: Deps, device: string, id: string, step: Step) {
  const at = deps.now().toISOString();
  const { reservation, ...rest } = step;
  return queueOutbox(deps, 'reservation', id, { ...rest, at, reservation: { ...reservation, id, deviceId: device, createdAt: at } });
}

export interface ReservationForm {
  staffId: string;
  /** Absent: a new booking. */
  id?: string;
  tableId: string | null;
  name: string;
  /** As typed; empty keeps the number already held. */
  phone: string;
  partySize: number;
  at: string;
  note: string;
  approvedBy?: string;
}

export async function saveReservation(deps: Deps, f: ReservationForm): Promise<LocalReservation> {
  const name = f.name.trim();
  if (name === '' || name.length > 60) throw new ValidationError('Enter a name (at most 60 characters)');
  if (!Number.isInteger(f.partySize) || f.partySize < 1 || f.partySize > 500) throw new ValidationError('Enter how many people');
  if (Number.isNaN(Date.parse(f.at))) throw new ValidationError('Choose a date and time');
  const last = toMyt(new Date(deps.now().getTime() + RESERVATION_DAYS * 86_400_000)).dateISO;
  const day = toMyt(new Date(f.at)).dateISO;
  if (day < toMyt(deps.now()).dateISO || day > last) {
    throw new ValidationError(`A tablet books today to ${RESERVATION_DAYS} days ahead. Use the back office for other dates.`);
  }
  const phone = f.phone.trim() === '' ? null : normalizeMyPhone(f.phone);
  if (f.phone.trim() !== '' && phone === null) throw new ValidationError('That is not a Malaysian phone number');
  const device = await deviceId(deps);
  const note = f.note.trim().slice(0, 300);
  return deps.db.transaction('rw', stores(deps), async () => {
    const old = f.id === undefined ? undefined : await load(deps, f.id);
    if (old && old.status !== 'booked') throw new ValidationError('Only a booked reservation can be changed');
    const row: LocalReservation = {
      id: old?.id ?? deps.newId(), tableId: f.tableId, name, phoneMask: phone ? maskMyPhone(phone) : (old?.phoneMask ?? null),
      partySize: f.partySize, at: new Date(f.at).toISOString(), note, status: 'booked',
      createdAt: old?.createdAt ?? deps.now().toISOString(), deposits: old?.deposits ?? [],
    };
    await deps.db.reservations.put(row);
    await queueStep(deps, device, row.id, {
      op: 'save', staffId: f.staffId,
      reservation: { tableId: row.tableId, name, ...(phone ? { phone } : {}), partySize: row.partySize, at: row.at, note },
      ...(f.approvedBy ? { approvedBy: f.approvedBy } : {}),
    });
    return row;
  });
}

/** Seats the party at `tableId` (or the table booked). The caller then opens that table's order. */
export async function seatReservation(deps: Deps, args: { id: string; staffId: string; tableId: string | null }): Promise<LocalReservation> {
  const device = await deviceId(deps);
  return deps.db.transaction('rw', stores(deps), async () => {
    const r = await load(deps, args.id);
    if (r.status === 'seated') return r;
    if (r.status === 'cancelled') throw new ValidationError('That reservation was cancelled');
    const row: LocalReservation = { ...r, status: 'seated', tableId: args.tableId ?? r.tableId };
    await deps.db.reservations.put(row);
    await queueStep(deps, device, r.id, { op: 'seat', staffId: args.staffId, reservation: { tableId: row.tableId } });
    return row;
  });
}

/**
 * No-show, cancel, or ('settle') only the money of a booking already closed. A held deposit must be refunded or kept, which
 * needs a manager (`approvedBy`); a cash refund comes out of the open shift's drawer.
 */
export async function closeReservation(
  deps: Deps,
  args: { id: string; staffId: string; op: 'no_show' | 'cancel' | 'settle'; settle?: 'refund' | 'forfeit'; approvedBy?: string },
): Promise<void> {
  const device = await deviceId(deps);
  await deps.db.transaction('rw', stores(deps), async () => {
    const r = await load(deps, args.id);
    const held = r.deposits.find((d) => d.status === 'held');
    const status = args.op === 'no_show' ? 'no_show' : args.op === 'cancel' ? 'cancelled' : r.status;
    if (args.op === 'no_show' && r.status !== 'booked') throw new ValidationError('Only a booked reservation can be a no-show');
    if (args.op === 'cancel' && r.status === 'cancelled') return;
    if (held && args.op !== 'settle' && !args.settle) throw new ValidationError('Refund or keep its deposit');
    if (args.settle && (!held || !args.approvedBy)) throw new ValidationError(held ? 'A manager must allow that' : 'No deposit is held');
    const shift = await getOpenShift(deps);
    if (args.settle === 'refund' && !shift) throw new NoOpenShiftError('No shift is open');
    const at = deps.now().toISOString();
    const settled = args.settle === 'refund' ? 'refunded' : 'forfeited';
    await deps.db.reservations.put({
      ...r,
      status,
      deposits: args.settle ? r.deposits.map((d) => (d.id === held!.id ? { ...d, status: settled } : d)) : r.deposits,
    });
    if (args.settle === 'refund') {
      await deps.db.depositMoves.put({ id: `${held!.id}:refunded`, shiftId: shift!.id, kind: 'refunded', sen: held!.sen, method: held!.method, createdAt: at });
    }
    await queueStep(deps, device, r.id, {
      op: args.op,
      staffId: args.staffId,
      ...(args.settle
        ? { settle: { id: held!.id, deviceId: device, kind: args.settle, sen: held!.sen, method: held!.method, shiftId: shift?.id ?? null, createdAt: at } }
        : {}),
      ...(args.approvedBy ? { approvedBy: args.approvedBy } : {}),
    });
  });
}

/** Takes a deposit with any active payment type. It is money held, not a sale: no tax, no points. */
export async function takeDeposit(
  deps: Deps,
  args: { id: string; staffId: string; sen: Sen; method: string; paymentRef?: string | null; approvedBy?: string },
): Promise<LocalDeposit> {
  if (!Number.isSafeInteger(args.sen) || args.sen <= 0 || args.sen > 100_000_000) throw new ValidationError('Enter the deposit amount');
  if (args.sen % 5 !== 0) throw new ValidationError('A deposit ends in 0 or 5 sen');
  const ref = cleanPaymentRef(args.paymentRef);
  const type = await findPaymentType(deps, args.method);
  if (!type || !type.active || type.kind === 'store_credit') throw new ValidationError('That payment type is not available');
  if (type.needsReference && ref === null) throw new ValidationError(`${type.name} needs a reference`);
  const device = await deviceId(deps);
  return deps.db.transaction('rw', stores(deps), async () => {
    const r = await load(deps, args.id);
    if (r.status === 'cancelled' || r.status === 'no_show') throw new ValidationError('That reservation is closed');
    if (r.deposits.some((d) => d.status === 'held')) throw new ValidationError('A deposit is already held for this reservation');
    const shift = await getOpenShift(deps);
    if (!shift) throw new NoOpenShiftError('No shift is open');
    const prev = (await deps.db.meta.get('depositSeq'))?.value;
    const seq = (typeof prev === 'number' ? prev : 0) + 1;
    await deps.db.meta.put({ key: 'depositSeq', value: seq });
    const at = deps.now().toISOString();
    const deposit: LocalDeposit = {
      id: deps.newId(), sen: args.sen, method: type.id, status: 'held', receiptNo: `${device}-D${String(seq).padStart(6, '0')}`, takenAt: at,
    };
    await deps.db.reservations.put({ ...r, deposits: [...r.deposits, deposit] });
    await deps.db.depositMoves.put({ id: `${deposit.id}:taken`, shiftId: shift.id, kind: 'taken', sen: args.sen, method: type.id, createdAt: at });
    await queueStep(deps, device, r.id, {
      op: 'take',
      staffId: args.staffId,
      deposit: { id: deposit.id, deviceId: device, sen: args.sen, method: type.id, paymentRef: ref, receiptNo: deposit.receiptNo, shiftId: shift.id, createdAt: at },
      ...(args.approvedBy ? { approvedBy: args.approvedBy } : {}),
    });
    return deposit;
  });
}

/** What the printed deposit (or refund) slip says. */
export async function depositSlip(
  deps: Deps,
  r: LocalReservation,
  d: LocalDeposit,
  staffName: string,
  refunded = false,
): Promise<DepositSlipInput> {
  const settings = await deps.db.settings.get('settings');
  if (!settings) throw new Error('Settings are missing');
  const type = await findPaymentType(deps, d.method);
  return {
    businessName: settings.businessName,
    ...(settings.outlet?.multi ? { outletName: settings.outlet.name } : {}),
    receiptNo: d.receiptNo,
    createdAt: refunded ? deps.now().toISOString() : d.takenAt,
    staffName,
    customerName: r.name,
    partySize: r.partySize,
    reservedAt: r.at,
    amountSen: d.sen,
    paymentName: type?.name ?? d.method,
    ...(refunded ? { refunded: true } : {}),
  };
}

/** The full number, online only. */
export async function lookupPhone(transport: SyncTransport | null, id: string, staffId: string): Promise<string | null> {
  if (!transport) throw new ValidationError('This needs a connection to the server');
  try {
    const r = (await transport.rpc('reservation_phone', { p: { reservation_id: id, staff_id: staffId } })) as { phone: string | null };
    return r.phone;
  } catch {
    throw new ValidationError('This needs a connection to the server');
  }
}
