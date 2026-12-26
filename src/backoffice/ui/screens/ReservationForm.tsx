import { type FormEvent } from 'react';
import { depositNeeded, formatRM, mytInstant, tableClashes, type ReservationSettings } from '../../../domain';
import { type DiningTable } from '../../services/floor';
import { type BoReservation } from '../../services/reservations';
import { Button } from '../../../ui';
import { Field, inputClass } from '../components/Field';
import { OutletPicker } from '../components/OutletPicker';
import type { OutletSet } from '../../services/outlets';
import { timeOf } from './reservationTime';

export interface Draft {
  id?: string;
  outletId: string | null;
  tableId: string;
  date: string;
  time: string;
  name: string;
  phone: string;
  party: string;
  note: string;
}

export function ReservationForm({ draft, onChange, onSubmit, onClose, outlets, tables, data, busy }: {
  draft: Draft;
  onChange: (draft: Draft) => void;
  onSubmit: (e: FormEvent) => void;
  onClose: () => void;
  outlets: OutletSet | null;
  tables: DiningTable[];
  data: { rows: BoReservation[]; settings: ReservationSettings } | null;
  busy: boolean;
}) {
  const at = mytInstant(draft.date, draft.time);
  const clashes = at && data
    ? tableClashes(data.rows, { id: draft.id, tableId: draft.tableId || null, at }, data.settings.sittingMinutes)
    : [];
  const field = (key: 'name' | 'phone' | 'party' | 'note' | 'date' | 'time', label: string, type = 'text') => (
    <Field label={label}>
      <input type={type} className={inputClass} value={draft[key]} onChange={(e) => onChange({ ...draft, [key]: e.target.value })} />
    </Field>
  );

  return (
    <form aria-label="Reservation form" onSubmit={onSubmit} className="mt-3 grid max-w-3xl grid-cols-2 gap-3 rounded-2xl border border-line bg-surface p-4">
      {!draft.id && outlets?.multi ? (
        <OutletPicker outlets={outlets} value={draft.outletId} allLabel={null} label="At outlet" className="col-span-2"
          onChange={(id) => onChange({ ...draft, outletId: id, tableId: '' })} />
      ) : null}
      {field('date', 'Date of booking', 'date')}
      {field('time', 'Time', 'time')}
      {field('name', 'Name')}
      {field('phone', 'Phone')}
      {field('party', 'People', 'number')}
      <Field label="Table">
        <select className={inputClass} value={draft.tableId} onChange={(e) => onChange({ ...draft, tableId: e.target.value })}>
          <option value="">Not chosen</option>
          {tables.filter((t) => t.active && t.outletId === draft.outletId).map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </select>
      </Field>
      <div className="col-span-2">{field('note', 'Note')}</div>
      {clashes.length > 0 && (
        <p role="status" className="col-span-2 rounded-xl bg-warn/15 p-3 text-sm">
          That table is also booked for {clashes.map((c) => `${c.name} at ${timeOf(c.at)}`).join(', ')}. You can still save.
        </p>
      )}
      {data && depositNeeded(Number(draft.party), data.settings) && (
        <p className="col-span-2 rounded-xl bg-sunk p-3 text-sm">
          A party of {draft.party} should leave a deposit
          {data.settings.defaultDepositSen > 0 ? ` of ${formatRM(data.settings.defaultDepositSen)}` : ''}. It is taken at the counter.
        </p>
      )}
      <div className="col-span-2 flex gap-2">
        <Button type="submit" variant="primary" className="text-sm" disabled={busy}>Save</Button>
        <Button className="text-sm" onClick={onClose}>Close</Button>
      </div>
    </form>
  );
}
