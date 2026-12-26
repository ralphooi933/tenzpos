import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { formatRM, type Sen } from '../../../domain';
import { formatMytDateTime } from '../../format';
import type { StaffRow } from '../../services/staff';
import { editShift, loadShiftReview, type ShiftReview } from '../../services/shifts';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { MoneyInput } from '../components/MoneyInput';
import { RecordedByField } from '../components/RecordedByField';
import { Badge, Button, errorBoxClass } from '../../../ui';
import { CHANGED_ELSEWHERE, messageOf } from '../errors';

const KIND_LABELS: Record<string, string> = {
  cash_sale: 'Cash sale',
  cash_deposit: 'Reservation deposit',
  cash_deposit_refund: 'Deposit refund',
  cash_preorder_payment: 'Pre-order payment',
  cash_refund: 'Cash refund',
  cash_in: 'Cash in',
  cash_out: 'Cash out',
};

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex justify-between gap-6 border-b border-line-soft py-1">
      <dt className="text-ink-2">{label}</dt>
      <dd className="tabular-nums">{children}</dd>
    </div>
  );
}

function CashEvents({ events }: { events: ShiftReview['cashEvents'] }) {
  return (
    <>
      <h3 className="mt-4 text-xs font-bold uppercase tracking-wide text-ink-3">Cash events</h3>
      {events.length === 0 ? (
        <p className="text-sm text-ink-3">No cash events on this shift.</p>
      ) : (
        <table aria-label="Cash events" className="mt-1 w-full max-w-2xl text-left text-sm">
          <tbody>
            {events.map((ev, i) => (
              <tr key={i} className="border-b border-line-soft">
                <td className="py-1 text-ink-3">{formatMytDateTime(ev.at)}</td>
                <td>{KIND_LABELS[ev.kind] ?? ev.kind}</td>
                <td className="text-ink-2">{ev.note}</td>
                <td className="text-right tabular-nums">
                  {ev.kind === 'cash_refund' || ev.kind === 'cash_out' || ev.kind === 'cash_deposit_refund' ? '-' : ''}
                  {formatRM(ev.sen)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

function EditHistory({ edits, who }: { edits: ShiftReview['edits']; who: (staff: string | null) => string }) {
  return (
    <>
      <h3 className="mt-4 text-xs font-bold uppercase tracking-wide text-ink-3">Edit history</h3>
      {edits.length === 0 ? (
        <p className="text-sm text-ink-3">No edits yet.</p>
      ) : (
        <table aria-label="Edit history" className="mt-1 w-full text-left text-sm">
          <thead>
            <tr className="border-b border-line text-xs uppercase tracking-wide text-ink-3">
              <th className="py-1">When</th>
              <th>Source</th>
              <th>By</th>
              <th>Reason</th>
              <th>Float</th>
              <th>Counted</th>
            </tr>
          </thead>
          <tbody>
            {edits.map((ed) => (
              <tr key={ed.id} className="border-b border-line-soft">
                <td className="py-1">{formatMytDateTime(ed.at)}</td>
                <td>{ed.source === 'back_office' ? 'Back office' : 'Tablet'}</td>
                <td>{who(ed.editedBy)}</td>
                <td>{ed.reason ?? ''}</td>
                <td>{ed.oldFloatSen === ed.newFloatSen ? '-' : `${formatRM(ed.oldFloatSen)} to ${formatRM(ed.newFloatSen)}`}</td>
                <td>
                  {ed.oldCountedSen === ed.newCountedSen || ed.newCountedSen === null
                    ? '-'
                    : `${ed.oldCountedSen === null ? 'none' : formatRM(ed.oldCountedSen)} to ${formatRM(ed.newCountedSen)}`}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

/** One shift in detail: its figures, cash events and edit history, and the owner's correction of a closed one. */
export function ShiftReviewPanel({ id, owners, names }: { id: string; owners: StaffRow[]; names: Map<string, string> }) {
  const deps = useBoDeps();
  const [review, setReview] = useState<ShiftReview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [floatSen, setFloatSen] = useState<Sen | null>(null);
  const [countedSen, setCountedSen] = useState<Sen | null>(null);
  const [reason, setReason] = useState('');
  const [staffId, setStaffId] = useState(owners[0]?.id ?? '');
  const [formKey, setFormKey] = useState(0);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    setReview(await loadShiftReview(deps, id));
  }, [deps, id]);

  useEffect(() => {
    setReview(null);
    setError(null);
    setNotice(null);
    reload().catch((e: unknown) => setError(messageOf(e)));
  }, [reload]);

  useEffect(() => {
    if (staffId === '' && owners[0]) setStaffId(owners[0].id);
  }, [owners, staffId]);

  const resetForm = () => {
    setFloatSen(null);
    setCountedSen(null);
    setReason('');
    setFormKey((k) => k + 1);
  };

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!review) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const res = await editShift(deps, {
        shiftId: id,
        baseVersion: review.shift.version,
        staffId,
        reason,
        ...(floatSen !== null ? { openingFloatSen: floatSen } : {}),
        ...(countedSen !== null ? { countedCashSen: countedSen } : {}),
      });
      setNotice(res.status === 'conflict' ? CHANGED_ELSEWHERE : 'Saved');
      resetForm();
      await reload();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  if (!review) {
    return error ? <p role="alert" className={`mt-3 ${errorBoxClass}`}>{error}</p> : <p className="mt-3 text-ink-2">Loading...</p>;
  }
  const { shift } = review;
  const who = (staff: string | null): string => (staff === null ? '' : (names.get(staff) ?? staff));
  const mismatch = review.storedMismatchSen;

  return (
    <section aria-label="Shift review" className="mt-4 rounded-2xl border border-line bg-surface p-4">
      <h2 className="text-lg font-bold tracking-tight">
        Shift on {formatMytDateTime(shift.openedAt)} ({shift.deviceId}){' '}
        <Badge tone={review.open ? 'live' : 'neutral'}>{review.open ? 'Open' : 'Closed'}</Badge>
      </h2>
      <p className="text-sm text-ink-2">
        Opened by {who(shift.openedBy)}
        {shift.closedAt ? `, closed ${formatMytDateTime(shift.closedAt)} by ${who(shift.closedBy)}` : ''}.
      </p>

      <dl className="mt-3 max-w-md text-sm">
        <Row label="Opening float">{formatRM(shift.openingFloatSen)}</Row>
        <Row label="Expected (recomputed)">{formatRM(review.recomputedExpectedSen)}</Row>
        <Row label="Counted">{shift.countedCashSen === null ? 'Not counted yet' : formatRM(shift.countedCashSen)}</Row>
        <Row label="Difference">{review.differenceSen === null ? 'n/a' : formatRM(review.differenceSen)}</Row>
      </dl>
      {mismatch !== null && mismatch !== 0 && review.storedExpectedSen !== null ? (
        <p role="alert" className="mt-2 rounded-xl bg-warn/10 px-3 py-2 text-sm text-warn ring-1 ring-warn/40">
          {`The tablet stored ${formatRM(review.storedExpectedSen)}, which differs from the recomputed figure by ${formatRM(Math.abs(mismatch))}.`}
        </p>
      ) : null}

      <CashEvents events={review.cashEvents} />
      <EditHistory edits={review.edits} who={who} />

      {review.open ? (
        <p className="mt-4 max-w-xl text-sm text-ink-2">
          An open shift cannot be edited: its tablet is still counting the drawer. Correct it after the shift is closed.
        </p>
      ) : (
      <form key={formKey} aria-label="Edit shift form" onSubmit={(e) => void save(e)} className="mt-4 grid max-w-xl grid-cols-2 gap-3">
        <h3 className="col-span-2 text-xs font-bold uppercase tracking-wide text-ink-3">Correct this shift</h3>
        <MoneyInput label="Corrected opening float" value={floatSen} onChange={setFloatSen} />
        <MoneyInput label="Corrected counted cash" value={countedSen} onChange={setCountedSen} />
        <div className="col-span-2">
          <Field label="Reason">
            <input className={inputClass} value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
        </div>
        <RecordedByField owners={owners} value={staffId} onChange={setStaffId} />
        <div className="col-span-2 flex items-center gap-3">
          <Button variant="primary" type="submit" disabled={busy} className="text-sm">
            Save edit
          </Button>
          {notice ? <span role="status" className="text-sm text-ink-2">{notice}</span> : null}
        </div>
        {error ? (
          <p role="alert" className={`col-span-2 text-sm ${errorBoxClass}`}>
            {error}
          </p>
        ) : null}
        <p className="col-span-2 text-xs text-ink-3">
          Every change is recorded with who made it and why. Leave a box empty to keep its value.
        </p>
      </form>
      )}
    </section>
  );
}
