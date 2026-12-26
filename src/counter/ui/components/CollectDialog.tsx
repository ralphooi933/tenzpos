import { useId, useState } from 'react';
import { formatDateDMY, isClosedDay, nextWorkingDay, parseInstant } from '../../../domain';
import { DateField } from '../../../shared/DateField';
import { TimeSelect } from '../../../shared/TimeSelect';
import { pickupAtFor, pickupDate, timeText } from '../pickupFormat';
import { Button, inputClass } from '../../../ui';
import { Dialog } from './Dialog';

/** When and for whom a sale will be collected later. No details at all means the customer takes it now. */
export interface CollectDetails {
  pickupAt: string;
  customerName: string;
  phone: string;
  notes: string;
}

const FIELD = `${inputClass} mt-1 w-full text-lg font-normal focus:outline-none focus:ring-2 focus:ring-live/30`;

export function CollectDialog({
  initial,
  startLater,
  todayISO,
  closedWeekdays,
  holidays,
  onSave,
  onClose,
}: {
  initial: CollectDetails | null;
  /** Open on "Later" even with nothing chosen yet (the New order button). */
  startLater: boolean;
  todayISO: string;
  closedWeekdays: number[];
  holidays: string[];
  onSave: (d: CollectDetails | null) => void;
  onClose: () => void;
}) {
  const uid = useId();
  const [later, setLater] = useState(initial !== null || startLater);
  const [date, setDate] = useState(() =>
    initial ? pickupDate(initial.pickupAt) : (nextWorkingDay(todayISO, closedWeekdays, holidays) ?? todayISO),
  );
  const [time, setTime] = useState(() => (initial ? timeText(initial.pickupAt) : ''));
  const [name, setName] = useState(initial?.customerName ?? '');
  const [phone, setPhone] = useState(initial?.phone ?? '');
  const [notes, setNotes] = useState(initial?.notes ?? '');

  const validDate = /^\d{4}-\d{2}-\d{2}$/.test(date) && !Number.isNaN(parseInstant(pickupAtFor(date, '00:00')));
  const closed = later && validDate && isClosedDay(date, closedWeekdays, holidays);
  const passed = later && validDate && date < todayISO;
  const canSave = !later || (validDate && !passed && /^\d{2}:\d{2}$/.test(time) && name.trim() !== '' && phone.trim() !== '');

  function save() {
    if (!canSave) return;
    onSave(later ? { pickupAt: pickupAtFor(date, time), customerName: name.trim(), phone: phone.trim(), notes: notes.trim() } : null);
  }

  const toggle = (isLater: boolean, label: string) => (
    <button
      type="button"
      aria-pressed={later === isLater}
      onClick={() => setLater(isLater)}
      className={`min-h-14 flex-1 rounded-full text-xl font-bold ${
        later === isLater
          ? isLater
            ? 'bg-preorder/20 text-preorder-ink ring-1 ring-preorder'
            : 'bg-raised text-ink'
          : 'text-ink-2'
      }`}
    >
      {label}
    </button>
  );

  return (
    <Dialog title="Collect" onClose={onClose}>
      <div className="mb-5 flex gap-1 rounded-full bg-sunk p-1">
        {toggle(false, 'Now')}
        {toggle(true, 'Later')}
      </div>
      {later && (
        <div className="mb-4 space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <label htmlFor={`${uid}-date`} className="block text-base font-bold text-ink-2">
              Pickup date
              <DateField id={`${uid}-date`} value={date} onChange={setDate} className={`${FIELD} relative flex items-center`} />
            </label>
            <label htmlFor={`${uid}-time`} className="block text-base font-bold text-ink-2">
              Pickup time
              <TimeSelect id={`${uid}-time`} value={time} onChange={setTime} className={FIELD} />
            </label>
          </div>
          {closed && (
            <p role="status" className="rounded-xl bg-warn/15 p-3 text-lg font-medium text-warn">
              Shop is closed on {formatDateDMY(date)}
            </p>
          )}
          {passed && (
            <p role="status" className="rounded-xl bg-danger/15 p-3 text-lg font-bold text-danger">
              {formatDateDMY(date)} has already passed
            </p>
          )}
          <label htmlFor={`${uid}-name`} className="block text-base font-bold text-ink-2">
            Customer name
            <input id={`${uid}-name`} type="text" value={name} onChange={(e) => setName(e.target.value)} className={FIELD} />
          </label>
          <label htmlFor={`${uid}-phone`} className="block text-base font-bold text-ink-2">
            Phone
            <input id={`${uid}-phone`} type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} className={FIELD} />
          </label>
          <label htmlFor={`${uid}-notes`} className="block text-base font-bold text-ink-2">
            Notes
            <input id={`${uid}-notes`} type="text" value={notes} onChange={(e) => setNotes(e.target.value)} className={FIELD} />
          </label>
        </div>
      )}
      <Button variant="primary" size="lg" disabled={!canSave} onClick={save} className="w-full text-xl">
        Save
      </Button>
    </Dialog>
  );
}
