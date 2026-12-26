import { useEffect, useState } from 'react';
import { OutletPicker } from '../components/OutletPicker';
import { useOutlets } from '../useOutlets';
import { formatRM } from '../../../domain';
import { formatMytDateTime } from '../../format';
import { listStaff, type StaffRow } from '../../services/staff';
import { listShifts, type ShiftRow } from '../../services/shifts';
import { useBoDeps } from '../BoDepsContext';
import { DateField } from '../../../shared/DateField';
import { Field, dateBoxClass } from '../components/Field';
import { Button, errorBoxClass } from '../../../ui';
import { messageOf } from '../errors';
import { ShiftReviewPanel } from './ShiftReviewPanel';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function Shifts() {
  const deps = useBoDeps();
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [rows, setRows] = useState<ShiftRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [staff, setStaff] = useState<StaffRow[]>([]);
  const outlets = useOutlets();
  const [outletId, setOutletId] = useState<string | null>(null);

  const dateError = (from !== '' && !DATE.test(from)) || (to !== '' && !DATE.test(to)) ? 'A date must look like 2026-11-25' : null;

  useEffect(() => {
    listStaff(deps).then(setStaff).catch(() => undefined);
  }, [deps]);

  useEffect(() => {
    if (dateError) return;
    let live = true;
    setError(null);
    listShifts(deps, { from: from || undefined, to: to || undefined, outletId: outlets?.multi ? outletId : null })
      .then((r) => live && setRows(r))
      .catch((e: unknown) => {
        if (!live) return;
        setRows([]);
        setError(messageOf(e));
      });
    return () => {
      live = false;
    };
  }, [deps, from, to, outletId, outlets?.multi, dateError]);

  const names = new Map(staff.map((s) => [s.id, s.name]));
  const owners = staff.filter((s) => s.role === 'owner' && s.active);
  const shownError = dateError ?? error;

  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">Shifts</h1>
      <div className="mt-3 flex max-w-xl items-end gap-3">
        <Field label="From">
          <DateField clearable className={dateBoxClass} value={from} onChange={setFrom} />
        </Field>
        <Field label="To">
          <DateField clearable className={dateBoxClass} value={to} onChange={setTo} />
        </Field>
        <OutletPicker outlets={outlets} value={outletId} onChange={setOutletId} className="pb-3" />
      </div>
      {shownError ? (
        <p role="alert" className={`mt-2 ${errorBoxClass}`}>
          {shownError}
        </p>
      ) : null}
      {rows === null ? (
        dateError ? null : <p className="mt-3 text-ink-2">Loading...</p>
      ) : rows.length === 0 ? (
        <p className="mt-3 text-ink-2">No shifts in this range.</p>
      ) : (
        <table className="mt-3 w-full text-left text-sm">
          <thead>
            <tr className="border-b border-line text-xs uppercase tracking-wide text-ink-3">
              <th className="py-2">Opened</th>
              <th>Device</th>
              <th>Opened by</th>
              <th className="text-right">Float</th>
              <th className="text-right">Counted</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={s.id} className={`border-b border-line-soft hover:bg-surface ${selected === s.id ? 'bg-raised' : ''}`}>
                <td className="py-2">{formatMytDateTime(s.openedAt)}</td>
                <td>
                  {s.deviceId}
                  {outlets?.multi && s.outletId ? <div className="text-xs text-ink-3">{outlets.nameOf(s.outletId)}</div> : null}
                </td>
                <td>{names.get(s.openedBy) ?? s.openedBy}</td>
                <td className="text-right tabular-nums">{formatRM(s.openingFloatSen)}</td>
                <td className="text-right tabular-nums">{s.countedCashSen === null ? '' : formatRM(s.countedCashSen)}</td>
                <td>{s.closedAt === null ? 'Open' : 'Closed'}</td>
                <td className="text-right">
                  <Button
                    aria-label={`Review shift ${formatMytDateTime(s.openedAt)}`}
                    onClick={() => setSelected(s.id)}
                   className="text-sm">
                    Review
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {selected ? <ShiftReviewPanel id={selected} owners={owners} names={names} /> : null}
    </section>
  );
}
