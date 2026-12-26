import { type ReactNode } from 'react';
import { DEPOSIT_STATUS_LABELS, formatDateDMY, formatMyPhone, formatRM, RESERVATION_STATUS_LABELS } from '../../../domain';
import { type DiningTable } from '../../services/floor';
import { type BoDeposit, type BoReservation } from '../../services/reservations';
import { Badge, Button } from '../../../ui';
import { addDays } from '../../services/dashboardPeriod';
import type { OutletSet } from '../../services/outlets';
import { dayOf, timeOf } from './reservationTime';

const tone = { booked: 'live', seated: 'success', no_show: 'warn', cancelled: 'neutral' } as const;
type MarkAction = 'no_show' | 'cancel';
export type SettleKind = 'refund' | 'forfeit';
export type SettleAction = 'no_show' | 'cancel' | 'settle';

/** What can still be done with one booking. */
export function RowActions({ reservation: r, busy, onEdit, onSeat, onMark, onSettle }: {
  reservation: BoReservation;
  busy: boolean;
  onEdit: () => void;
  onSeat: () => void;
  onMark: (action: MarkAction) => void;
  onSettle: (deposit: BoDeposit, kind: SettleKind, action: SettleAction) => void;
}) {
  const held = r.deposits.find((d) => d.status === 'held');
  const closed = r.status === 'no_show' || r.status === 'cancelled';
  const small = 'text-sm';
  return (
    <div className="flex flex-wrap gap-1.5">
      {r.status === 'booked' && <Button className={small} disabled={busy} onClick={onEdit}>Edit</Button>}
      {(r.status === 'booked' || r.status === 'no_show') && (
        <Button className={small} disabled={busy} onClick={onSeat}>Seat</Button>
      )}
      {!held && r.status === 'booked' && <Button className={small} disabled={busy} onClick={() => onMark('no_show')}>No-show</Button>}
      {!held && r.status !== 'cancelled' && <Button className={small} disabled={busy} onClick={() => onMark('cancel')}>Cancel booking</Button>}
      {held && r.status === 'booked' && (
        <Button className={small} disabled={busy} onClick={() => onSettle(held, 'forfeit', 'no_show')}>No-show, keep deposit</Button>
      )}
      {held && (
        <>
          {held.methodKind !== 'cash' ? (
            <Button className={small} disabled={busy} onClick={() => onSettle(held, 'refund', closed ? 'settle' : 'cancel')}>
              {closed ? 'Refund deposit' : 'Cancel and refund'}
            </Button>
          ) : (
            <span className="text-xs text-ink-3">Refund cash at the counter</span>
          )}
          <Button className={small} disabled={busy} onClick={() => onSettle(held, 'forfeit', closed ? 'settle' : 'cancel')}>
            {closed ? 'Keep deposit' : 'Cancel and keep'}
          </Button>
        </>
      )}
    </div>
  );
}

export function DayTable({ rows, outlets, tables, actions }: {
  rows: BoReservation[];
  outlets: OutletSet | null;
  tables: DiningTable[];
  actions: (r: BoReservation) => ReactNode;
}) {
  const tableName = (id: string | null): string => tables.find((t) => t.id === id)?.name ?? '';
  const outletName = (id: string): string => outlets?.all.find((o) => o.id === id)?.name ?? '';
  if (rows.length === 0) return <p className="mt-4 text-sm text-ink-2">No reservations.</p>;
  return (
    <div className="mt-3 overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead className="text-ink-3">
          <tr>{['Time', 'Name', 'Phone', 'People', 'Table', ...(outlets?.multi ? ['Outlet'] : []), 'Status', 'Deposit', 'Actions'].map((h) => <th key={h} className="px-2 py-1">{h}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className="border-t border-line-soft align-top">
              <td className="px-2 py-2 tabular-nums">{timeOf(r.at)}</td>
              <td className="px-2 py-2 font-semibold">{r.name}{r.note ? <span className="block text-xs font-normal text-ink-3">{r.note}</span> : null}</td>
              <td className="px-2 py-2 tabular-nums">{r.phone ? formatMyPhone(r.phone) : ''}</td>
              <td className="px-2 py-2">{r.partySize}</td>
              <td className="px-2 py-2">{tableName(r.tableId)}</td>
              {outlets?.multi ? <td className="px-2 py-2">{outletName(r.outletId)}</td> : null}
              <td className="px-2 py-2"><Badge tone={tone[r.status]}>{RESERVATION_STATUS_LABELS[r.status]}</Badge></td>
              <td className="px-2 py-2">
                {r.deposits.map((d) => <span key={d.id} className="block">{formatRM(d.sen)} {d.methodName}: {DEPOSIT_STATUS_LABELS[d.status]}</span>)}
              </td>
              <td className="px-2 py-2">{actions(r)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function WeekView({ rows, from, onOpenDay }: { rows: BoReservation[]; from: string; onOpenDay: (date: string) => void }) {
  return (
    <div className="mt-3 grid grid-cols-7 gap-2 overflow-x-auto">
      {Array.from({ length: 7 }, (_, i) => addDays(from, i)).map((d) => (
        <section key={d} aria-label={formatDateDMY(d)} className="min-w-[7rem] rounded-xl border border-line bg-surface p-2">
          <h2 className="text-xs font-bold text-ink-3">{formatDateDMY(d).slice(0, 5)}</h2>
          <ul className="mt-1 flex flex-col gap-1">
            {rows.filter((r) => dayOf(r.at) === d).map((r) => (
              <li key={r.id}>
                <button type="button" className="w-full rounded-lg bg-sunk px-2 py-1 text-left text-xs"
                  onClick={() => onOpenDay(d)}>
                  <span className="tabular-nums">{timeOf(r.at)}</span> {r.name} ({r.partySize})
                  {r.status !== 'booked' ? <span className="block text-ink-3">{RESERVATION_STATUS_LABELS[r.status]}</span> : null}
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
