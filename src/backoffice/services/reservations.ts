import { ValidationError } from '../../counter/services/errors';
import { toCamel, toSnake } from '../../counter/sync/mapping';
import {
  DEFAULT_RESERVATION_SETTINGS, normalizeMyPhone, type DepositStatus, type PaymentKind, type ReservationSettings,
  type ReservationStatus, type Sen,
} from '../../domain';
import { GatewayError } from '../data/gateway';
import type { BoDeps } from '../deps';

export interface BoDeposit {
  id: string;
  sen: Sen;
  method: string;
  methodName: string;
  methodKind: PaymentKind | null;
  status: DepositStatus;
  receiptNo: string;
  takenAt: string;
}

export interface BoReservation {
  id: string;
  outletId: string;
  tableId: string | null;
  name: string;
  phone: string | null;
  partySize: number;
  at: string;
  note: string;
  status: ReservationStatus;
  deposits: BoDeposit[];
}

const REASONS: Record<string, string> = {
  'only a booked reservation can be changed': 'Only a booked reservation can be changed',
  'the reservation changed': 'The reservation changed. Reload and try again.',
  'refund or forfeit its deposit': 'A deposit is held: refund or keep it first',
  'refund a cash deposit at the counter': 'Refund a cash deposit at the counter, so the drawer is right',
  'the deposit is already settled': 'The deposit was already settled',
  'bad payload': 'Check the values and try again',
  'bad range': 'Choose at most two months',
};

async function readable<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof GatewayError && e.kind === 'rejected') throw new ValidationError(REASONS[e.reason] ?? e.reason);
    throw e;
  }
}

type Row = Record<string, unknown>;

export function loadReservations(
  deps: BoDeps,
  f: { from: string; to: string; outletId: string | null; status: ReservationStatus | null },
): Promise<{ rows: BoReservation[]; settings: ReservationSettings }> {
  return readable(async () => {
    const r = await deps.gw.rpc<{ rows?: Row[]; settings?: Row }>('bo_reservations', {
      p: { from: f.from, to: f.to, outlet_id: f.outletId ?? '', status: f.status ?? '' },
    });
    return {
      settings: { ...DEFAULT_RESERVATION_SETTINGS, ...(toCamel(r.settings ?? {}) as Partial<ReservationSettings>) },
      rows: (r.rows ?? []).map((x) => ({
        ...(toCamel(x) as unknown as BoReservation),
        at: new Date(String(x.at)).toISOString(),
        deposits: ((x.deposits ?? []) as Row[]).map((d) => toCamel(d) as unknown as BoDeposit),
      })),
    };
  });
}

export function saveBoReservation(
  deps: BoDeps,
  f: { id?: string; outletId: string | null; tableId: string | null; name: string; phone: string; partySize: number; at: string; note: string },
): Promise<void> {
  const phone = f.phone.trim() === '' ? null : normalizeMyPhone(f.phone);
  if (f.phone.trim() !== '' && phone === null) return Promise.reject(new ValidationError('That is not a Malaysian phone number'));
  if (f.name.trim() === '') return Promise.reject(new ValidationError('Enter a name'));
  if (!Number.isInteger(f.partySize) || f.partySize < 1 || f.partySize > 500) return Promise.reject(new ValidationError('Enter how many people'));
  return readable(async () => {
    await deps.gw.rpc('bo_save_reservation', {
      p: {
        ...(f.id ? { id: f.id } : {}), outlet_id: f.outletId ?? '', table_id: f.tableId, name: f.name.trim(),
        // An edit shows the stored number, so an empty box means it was removed.
        ...(phone ? { phone } : f.id ? { clear_phone: true } : {}), party_size: f.partySize, at: f.at, note: f.note.trim(),
      },
    });
  });
}

export function actOnReservation(
  deps: BoDeps,
  a: { id: string; action: 'seat' | 'no_show' | 'cancel' | 'settle'; settle?: 'refund' | 'forfeit'; depositId?: string },
): Promise<void> {
  return readable(async () => {
    await deps.gw.rpc('bo_reservation_action', {
      p: { id: a.id, action: a.action, ...(a.settle ? { settle: a.settle, deposit_id: a.depositId } : {}) },
    });
  });
}

export function saveReservationSettings(deps: BoDeps, s: ReservationSettings): Promise<void> {
  return readable(async () => {
    await deps.gw.rpc('bo_save_reservation_settings', { p: toSnake(s) });
  });
}
