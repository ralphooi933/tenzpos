import { useId, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { expectedCash, formatRM, type Sen } from '../../../domain';
import type { Staff } from '../../db/schema';
import { NoOpenShiftError, ValidationError } from '../../services/errors';
import { addCashMovement, getOpenShift, shiftCashEvents } from '../../services/shift';
import { Button, Panel, inputClass, errorBoxClass } from '../../../ui';
import { Dialog } from '../components/Dialog';
import { Money } from '../components/Money';
import { NumberPad } from '../components/NumberPad';
import { useApproval } from '../components/Approval';
import { useDeps } from '../DepsContext';
import { timeText } from '../pickupFormat';

function MovementDialog({
  kind,
  staff,
  approvedBy,
  inDrawer,
  onDone,
  onClose,
}: {
  kind: 'cash_in' | 'cash_out';
  staff: Staff;
  /** The manager who allowed it when the staff member's role does not hold cash in/out. */
  approvedBy?: string;
  /** Expected cash in the drawer now; undefined until loaded. */
  inDrawer: Sen | undefined;
  onDone: () => void;
  onClose: () => void;
}) {
  const uid = useId();
  const deps = useDeps();
  // One request id per dialog open, so a retried save cannot record the movement twice.
  const [requestId] = useState(() => deps.newId());
  const [sen, setSen] = useState<Sen>(0);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const label = kind === 'cash_in' ? 'Cash in' : 'Cash out';
  const tooMuch = kind === 'cash_out' && inDrawer !== undefined && sen > inDrawer;

  async function submit() {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await addCashMovement(deps, staff.id, kind, sen, reason, requestId, approvedBy);
      onDone();
    } catch (e) {
      setError(
        e instanceof NoOpenShiftError ? 'Open a shift first' : e instanceof ValidationError ? e.message : 'Something went wrong — please try again',
      );
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    <Dialog title={label} onClose={busy ? undefined : onClose}>
      {kind === 'cash_out' && (
        <p data-testid="drawer-cash" className="mb-3 text-center text-lg text-ink-2">
          In the drawer: <span className="font-semibold text-ink">{inDrawer === undefined ? '—' : formatRM(inDrawer)}</span>
        </p>
      )}
      <div className="mb-4 flex justify-center">
        <NumberPad value={sen} onChange={setSen} disabled={busy} />
      </div>
      <label htmlFor={`${uid}-reason`} className="mb-4 block text-lg font-semibold">
        Reason
        <input
          id={`${uid}-reason`}
          type="text"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          className={`${inputClass} mt-1 w-full text-lg font-normal`}
        />
      </label>
      <p role="alert" className={`mb-3 min-h-6 text-lg font-medium ${(tooMuch ? true : error) ? errorBoxClass : ''}`}>
        {tooMuch && inDrawer !== undefined ? `Not enough cash in the drawer (${formatRM(Math.max(0, inDrawer))})` : error}
      </p>
      <Button
        variant="primary"
        size="lg"
        disabled={busy || sen === 0 || reason.trim() === '' || tooMuch}
        onClick={() => void submit()}
        className="w-full text-xl"
      >
        {`Save ${label.toLowerCase()}`}
      </Button>
    </Dialog>
  );
}

export function CashDrawer({ staff }: { staff: Staff }) {
  const deps = useDeps();
  const approval = useApproval(staff);
  const [dialog, setDialog] = useState<{ kind: 'cash_in' | 'cash_out'; approvedBy?: string } | null>(null);
  const open = (kind: 'cash_in' | 'cash_out') =>
    approval.require('cash_in_out', (by) => setDialog({ kind, approvedBy: by?.id }), { title: 'Ask a manager for cash in/out' });
  const data = useLiveQuery(async () => {
    const shift = await getOpenShift(deps);
    if (!shift) return null;
    const [events, movements] = await Promise.all([
      shiftCashEvents(deps, shift.id),
      deps.db.cashMovements.where('shiftId').equals(shift.id).toArray(),
    ]);
    movements.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
    // A top-up's record holds no name (it would outlive an erased member): it is looked up through the top-up.
    const names = new Map<string, string>();
    for (const t of await deps.db.memberTopups.toArray()) {
      const name = (await deps.db.members.get(t.memberId))?.name;
      if (name) names.set(`${t.requestId}:cash`, name);
    }
    return { expected: expectedCash(shift.openingFloatSen, events), movements, names };
  }, [deps]);

  return (
    <section className="p-6">
      <h1 className="mb-4 text-3xl font-bold text-ink">Cash</h1>
      <Panel className="mb-4 flex items-center gap-6 p-5">
        <div className="flex-1">
          <p className="text-lg text-ink-2">Expected cash in drawer</p>
          <p data-testid="expected-cash" className="text-4xl font-bold tabular-nums text-ink">
            {data ? <Money sen={data.expected} /> : '—'}
          </p>
        </div>
        <Button variant="primary" onClick={() => open('cash_in')} className="text-lg">
          Cash in
        </Button>
        <Button onClick={() => open('cash_out')} className="text-lg font-semibold">
          Cash out
        </Button>
      </Panel>
      {data && data.movements.length === 0 && <p className="text-xl text-ink-2">No cash in or out yet</p>}
      <ul className="divide-y divide-line-soft rounded-2xl border border-line bg-surface">
        {data?.movements.map((m) => {
          const hhmm = timeText(m.createdAt);
          return (
            <li key={m.id} className="flex min-h-14 items-center gap-4 px-5 py-3 text-lg text-ink hover:bg-raised">
              <span className="tabular-nums text-ink-2">{hhmm}</span>
              <span className="w-24 font-semibold">{m.kind === 'cash_in' ? 'Cash in' : 'Cash out'}</span>
              <span className="flex-1">
                {m.reason}
                {data.names.has(m.requestId ?? '') ? `: ${data.names.get(m.requestId ?? '')}` : ''}
              </span>
              <Money sen={m.sen} className={`tabular-nums ${m.kind === 'cash_in' ? 'text-success' : 'text-danger'}`} />
            </li>
          );
        })}
      </ul>
      {approval.dialog}
      {dialog && <MovementDialog kind={dialog.kind} approvedBy={dialog.approvedBy} staff={staff} inDrawer={data?.expected} onDone={() => setDialog(null)} onClose={() => setDialog(null)} />}
    </section>
  );
}
