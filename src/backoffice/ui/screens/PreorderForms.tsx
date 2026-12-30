import { useEffect, useState, type FormEvent } from 'react';
import { mytInstant, type PaymentMethod } from '../../../domain';
import { DateField } from '../../../shared/DateField';
import { TimeSelect } from '../../../shared/TimeSelect';
import { cancelPreorder, loadPreorderPayment, type PreorderOutcome, type PreorderRow } from '../../services/preorders';
import type { StaffRow } from '../../services/staff';
import { useBoDeps } from '../BoDepsContext';
import { usePaymentTypes } from '../usePaymentTypes';
import { Field, dateBoxClass, inputClass } from '../components/Field';
import { RecordedByField } from '../components/RecordedByField';
import { Button, errorBoxClass } from '../../../ui';
import { messageOf } from '../errors';
import { mytParts } from './preorderTime';

/** Who collects, and when: the fields a new pre-order and an edited one share. */
export function PickupFields({ customer, setCustomer, phone, setPhone, date, setDate, time, setTime, notes, setNotes }: {
  customer: string; setCustomer: (v: string) => void;
  phone: string; setPhone: (v: string) => void;
  date: string; setDate: (v: string) => void;
  time: string; setTime: (v: string) => void;
  notes: string; setNotes: (v: string) => void;
}) {
  return (
    <>
      <Field label="Customer">
        <input className={inputClass} value={customer} onChange={(e) => setCustomer(e.target.value)} />
      </Field>
      <Field label="Phone">
        <input className={inputClass} value={phone} onChange={(e) => setPhone(e.target.value)} />
      </Field>
      <Field label="Pickup date">
        <DateField className={dateBoxClass} value={date} onChange={setDate} />
      </Field>
      <Field label="Pickup time">
        <TimeSelect className={`${inputClass} min-h-12`} value={time} onChange={setTime} />
      </Field>
      <div className="col-span-2">
        <Field label="Notes">
          <input className={inputClass} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </Field>
      </div>
    </>
  );
}

export function EditPanel({
  row,
  onSave,
  onClose,
  busy,
}: {
  row: PreorderRow;
  onSave(patch: { customerName: string; phone: string; pickupAt?: string; notes: string }): Promise<void>;
  onClose(): void;
  busy: boolean;
}) {
  const start = mytParts(row.pickupAt);
  const [customer, setCustomer] = useState(row.customerName);
  const [phone, setPhone] = useState(row.phone);
  const [date, setDate] = useState(start.date);
  const [time, setTime] = useState(start.time);
  const [notes, setNotes] = useState(row.notes);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (customer.trim() === '') return setError('Enter the customer name');
    if (phone.trim() === '') return setError('Enter the phone number');
    const pickupAt = mytInstant(date.trim(), time.trim());
    if (pickupAt === null) return setError('Choose the pickup date and time');
    // An unchanged pickup is not sent again, so an older order with odd minutes can still have its other details edited.
    const unchanged = date.trim() === start.date && time.trim() === start.time;
    await onSave({ customerName: customer, phone, ...(unchanged ? {} : { pickupAt }), notes });
  }

  return (
    <form aria-label="Edit pre-order form" onSubmit={(e) => void submit(e)} className="mt-3 grid max-w-2xl grid-cols-2 gap-3 rounded-2xl border border-line bg-surface p-4">
      <h2 className="col-span-2 text-lg font-bold tracking-tight">Edit order for {row.customerName}</h2>
      <p className="col-span-2 text-sm text-ink-2">Items and payment cannot be changed. To change them, cancel the order and enter it again.</p>
      <PickupFields {...{ customer, setCustomer, phone, setPhone, date, setDate, time, setTime, notes, setNotes }} />
      <div className="col-span-2 flex gap-2">
        <Button variant="primary" type="submit" disabled={busy} className="text-sm">
          Save changes
        </Button>
        <Button onClick={onClose} className="text-sm">
          Close
        </Button>
      </div>
      {error ? (
        <p role="alert" className={`col-span-2 text-sm ${errorBoxClass}`}>
          {error}
        </p>
      ) : null}
    </form>
  );
}

export function CancelPanel({
  row,
  owners,
  onDone,
  onClose,
}: {
  row: PreorderRow;
  owners: Array<{ id: string; name: string }>;
  onDone(outcome: PreorderOutcome): Promise<void>;
  onClose(): void;
}) {
  const deps = useBoDeps();
  const { types, nameOf } = usePaymentTypes();
  const paid = row.saleId !== null;
  const [saleMethod, setSaleMethod] = useState<PaymentMethod | null>(null);
  const [method, setMethod] = useState<PaymentMethod>('cash');
  const [reason, setReason] = useState('');
  const [staffId, setStaffId] = useState(owners[0]?.id ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const saleId = row.saleId;
    if (saleId === null) return;
    let live = true;
    loadPreorderPayment(deps, saleId)
      .then((p) => {
        if (!live || !p) return;
        setSaleMethod(p.paymentMethod);
        setMethod(p.paymentMethod);
      })
      .catch((e: unknown) => live && setError(messageOf(e)));
    return () => {
      live = false;
    };
  }, [deps, row.saleId]);

  // A refund goes back in cash, or by the method the customer paid with.
  const options: string[] = [...new Set([...types.filter((t) => t.kind === 'cash').map((t) => t.id), ...(saleMethod ? [saleMethod] : [])])];

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (paid && reason.trim() === '') return setError('Enter a reason');
    if (staffId === '') return setError('There is no active owner to record the cancellation under');
    setBusy(true);
    try {
      const outcome = await cancelPreorder(deps, {
        id: row.id,
        baseVersion: row.version,
        staffId,
        reason,
        method: paid ? method : undefined,
      });
      await onDone(outcome);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form aria-label="Cancel pre-order form" onSubmit={(e) => void submit(e)} className="mt-3 grid max-w-2xl grid-cols-2 gap-3 rounded-2xl border border-danger/40 bg-danger/10 p-4">
      <h2 className="col-span-2 text-lg font-bold tracking-tight">Cancel the order for {row.customerName}</h2>
      <p className="col-span-2 text-sm text-ink-2">
        {paid
          ? 'The whole payment is refunded. No stock moves, because it was only reserved.'
          : 'Nothing was paid, so there is no refund. The reserved stock is released.'}
      </p>
      <div className="col-span-2">
        <Field label="Reason">
          <input className={inputClass} value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
      </div>
      {paid ? (
        <Field label="Refund method">
          <select className={inputClass} value={method} onChange={(e) => setMethod(e.target.value as PaymentMethod)}>
            {options.map((m) => (
              <option key={m} value={m}>
                {nameOf(m)}
              </option>
            ))}
          </select>
        </Field>
      ) : null}
      <RecordedByField owners={owners} value={staffId} onChange={setStaffId} />
      <div className="col-span-2 flex gap-2">
        <Button variant="danger" type="submit" disabled={busy} className="text-sm">
          {paid ? 'Cancel order and refund' : 'Cancel order'}
        </Button>
        <Button onClick={onClose} className="text-sm">
          Keep order
        </Button>
      </div>
      {error ? (
        <p role="alert" className={`col-span-2 text-sm ${errorBoxClass}`}>
          {error}
        </p>
      ) : null}
    </form>
  );
}
