import type { Sen } from './money';

/* Reservations and deposits (server: supabase/migrations/20261224700000_reservations_deposits.sql). */

export type ReservationStatus = 'booked' | 'seated' | 'no_show' | 'cancelled';
export type DepositStatus = 'held' | 'applied' | 'refunded' | 'forfeited';

export const RESERVATION_STATUS_LABELS: Record<ReservationStatus, string> = {
  booked: 'Booked', seated: 'Seated', no_show: 'No-show', cancelled: 'Cancelled',
};
export const DEPOSIT_STATUS_LABELS: Record<DepositStatus, string> = {
  held: 'Held', applied: 'Used on a bill', refunded: 'Refunded', forfeited: 'Kept',
};

export interface ReservationSettings {
  /** Two bookings of one table closer together than this are warned about. */
  sittingMinutes: number;
  /** A party this size or larger should leave a deposit; null = never. */
  depositPartySize: number | null;
  defaultDepositSen: Sen;
}
export const DEFAULT_RESERVATION_SETTINGS: ReservationSettings = { sittingMinutes: 90, depositPartySize: null, defaultDepositSen: 0 };

interface Booking {
  id: string;
  tableId: string | null;
  at: string;
  status: ReservationStatus;
}

/** Other booked or seated parties of the same table within one sitting of `candidate`. A warning only: nothing is blocked. */
export function tableClashes<T extends Booking>(
  others: readonly T[],
  candidate: { id?: string; tableId: string | null; at: string },
  sittingMinutes: number,
): T[] {
  if (candidate.tableId === null) return [];
  const at = Date.parse(candidate.at);
  return others.filter(
    (r) =>
      r.id !== candidate.id &&
      r.tableId === candidate.tableId &&
      (r.status === 'booked' || r.status === 'seated') &&
      Math.abs(Date.parse(r.at) - at) < sittingMinutes * 60_000,
  );
}

export function depositNeeded(partySize: number, s: ReservationSettings): boolean {
  return s.depositPartySize !== null && partySize >= s.depositPartySize;
}

/** How a deposit meets a bill: what it pays, what goes back to the customer, and what is still to pay. */
export function splitDeposit(totalSen: Sen, depositSen: Sen): { appliedSen: Sen; returnedSen: Sen; dueSen: Sen } {
  const appliedSen = Math.max(0, Math.min(totalSen, depositSen));
  return { appliedSen, returnedSen: depositSen - appliedSen, dueSen: totalSen - appliedSen };
}
