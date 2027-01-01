import { useRef, useState, useEffect } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { cashBreakdown, type Sen } from '../../../domain';
import type { Staff } from '../../db/schema';
import { NoOpenShiftError, ValidationError } from '../../services/errors';
import { refreshFloor } from '../../services/tableOrders';
import { useSync } from '../SyncContext';
import { closeShift, getOpenShift, openOrderCount, shiftCashEvents } from '../../services/shift';
import { useApproval } from '../components/Approval';
import { Button, Panel, errorBoxClass } from '../../../ui';
import { Dialog } from '../components/Dialog';
import { Money } from '../components/Money';
import { NumberPad } from '../components/NumberPad';
import { useDeps } from '../DepsContext';

export interface ClosedSummary {
  expectedSen: Sen;
  countedSen: Sen;
  differenceSen: Sen;
}

/** Shown by App after the shift closes (the open shift is gone by then, so CloseShift itself is unmounted). */
export function ShiftClosedDialog({ summary, onDone }: { summary: ClosedSummary; onDone: () => void }) {
  return (
    <Dialog title="Shift closed">
      <dl className="mb-6 space-y-2 text-xl text-ink">
        <div className="flex justify-between">
          <dt>Expected</dt>
          <dd data-testid="result-expected">
            <Money sen={summary.expectedSen} />
          </dd>
        </div>
        <div className="flex justify-between">
          <dt>Counted</dt>
          <dd data-testid="result-counted">
            <Money sen={summary.countedSen} />
          </dd>
        </div>
        <div className="flex justify-between text-2xl font-bold">
          <dt>Difference</dt>
          <dd data-testid="result-difference" className={summary.differenceSen < 0 ? 'text-danger' : summary.differenceSen === 0 ? 'text-success' : 'text-ink'}>
            <Money sen={summary.differenceSen} />
          </dd>
        </div>
      </dl>
      <Button variant="primary" size="lg" onClick={onDone} className="w-full text-xl">
        Done
      </Button>
    </Dialog>
  );
}

export function CloseShift({ staff, onClosed }: { staff: Staff; onClosed: (summary: ClosedSummary) => void }) {
  const deps = useDeps();
  const approval = useApproval(staff);
  // The manager who allowed closing when this staff member's role does not.
  const [approvedBy, setApprovedBy] = useState<string | undefined>(undefined);
  const [counted, setCounted] = useState<Sen>(0);
  const [ordersOverrideBy, setOrdersOverrideBy] = useState<string | undefined>(undefined);
  const unpaid = useLiveQuery(() => openOrderCount(deps), [deps]) ?? 0;
  // Another tablet may have been paid for some of them since this one last looked.
  const { transport } = useSync();
  const stale = unpaid > 0;
  useEffect(() => {
    if (stale) void refreshFloor(deps, transport);
  }, [deps, transport, stale]);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState<string | null>(null);

  const breakdown = useLiveQuery(async () => {
    const shift = await getOpenShift(deps);
    if (!shift) return null;
    return cashBreakdown(shift.openingFloatSen, await shiftCashEvents(deps, shift.id));
  }, [deps]);

  async function close() {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const closed = await closeShift(deps, staff.id, counted, approvedBy, ordersOverrideBy);
      if (closed.expectedCashSen === null) throw new Error('Closed shift has no expected cash');
      onClosed({ expectedSen: closed.expectedCashSen, countedSen: counted, differenceSen: closed.differenceSen });
    } catch (e) {
      setConfirming(false);
      setError(
        e instanceof NoOpenShiftError ? 'No shift is open' : e instanceof ValidationError ? e.message : 'Something went wrong — please try again',
      );
      busyRef.current = false;
      setBusy(false);
    }
  }

  const rows: { id: string; label: string; sen: Sen; sign: string }[] = breakdown
    ? [
        { id: 'float', label: 'Opening float', sen: breakdown.float, sign: '' },
        { id: 'cash-sales', label: 'Cash sales', sen: breakdown.cashSales, sign: '+' },
        { id: 'cash-preorders', label: 'Cash pre-orders', sen: breakdown.cashPreorders, sign: '+' },
        { id: 'cash-refunds', label: 'Cash refunds', sen: breakdown.cashRefunds, sign: '−' },
        ...(breakdown.deposits ? [{ id: 'deposits', label: 'Deposits', sen: breakdown.deposits, sign: '+' }] : []),
        ...(breakdown.depositRefunds ? [{ id: 'deposit-refunds', label: 'Deposit refunds', sen: breakdown.depositRefunds, sign: '−' }] : []),
        { id: 'cash-in', label: 'Cash in', sen: breakdown.cashIn, sign: '+' },
        { id: 'cash-out', label: 'Cash out', sen: breakdown.cashOut, sign: '−' },
      ]
    : [];

  return (
    <section className="p-6 max-sm:p-3">
      <h1 className="mb-4 text-3xl font-bold text-ink">Close shift</h1>
      <div className="flex flex-wrap gap-8">
        <Panel className="min-w-80 flex-1 p-5">
          <dl className="space-y-2 text-xl tabular-nums text-ink">
            {rows.map((r) => (
              <div key={r.id} className="flex justify-between">
                <dt>
                  {r.sign && <span className="mr-2 text-ink-3">{r.sign}</span>}
                  {r.label}
                </dt>
                <dd data-testid={`breakdown-${r.id}`}>
                  <Money sen={r.sen} />
                </dd>
              </div>
            ))}
            {breakdown && (
              <div className="flex justify-between border-t border-line pt-2 text-2xl font-bold">
                <dt>Expected cash</dt>
                <dd data-testid="breakdown-expected">
                  <Money sen={breakdown.expected} />
                </dd>
              </div>
            )}
          </dl>
        </Panel>
        <div>
          <p className="mb-2 text-lg font-semibold text-ink-2">Counted cash</p>
          <NumberPad value={counted} onChange={setCounted} disabled={busy} />
          <p role="alert" className={`my-3 min-h-6 text-lg font-medium ${error ? errorBoxClass : ''}`}>
            {error}
          </p>
          <Button
            variant="primary"
            size="xl"
            disabled={busy || !breakdown}
            onClick={() =>
              approval.require('close_shift', (by) => {
                setApprovedBy(by?.id);
                if (unpaid === 0) return setConfirming(true);
                // Closing over unpaid tables takes someone who may refund.
                approval.require('refund', (manager) => { setOrdersOverrideBy(manager?.id ?? staff.id); setConfirming(true); },
                  { title: 'Unpaid tables: ask a manager to close anyway', pin: true });
              }, { title: 'Ask a manager to close the shift' })
            }
            className="w-80 font-bold"
          >
            Close shift
          </Button>
        </div>
      </div>
      {confirming && (
        <Dialog title="Close the shift?" onClose={busy ? undefined : () => setConfirming(false)}>
          <p className="mb-4 text-lg text-ink">
            Counted cash is <Money sen={counted} className="font-bold" />. This ends the shift and locks the till.
          </p>
          <div className="flex gap-3">
            <Button size="lg" disabled={busy} onClick={() => setConfirming(false)} className="flex-1 text-xl font-semibold">
              Cancel
            </Button>
            <Button variant="primary" size="lg" disabled={busy} onClick={() => void close()} className="flex-1 text-xl">
              Close shift
            </Button>
          </div>
        </Dialog>
      )}
      {approval.dialog}
    </section>
  );
}
