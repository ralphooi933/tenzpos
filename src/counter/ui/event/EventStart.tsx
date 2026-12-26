import { useState, type FormEvent } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { formatAmount, parseRM, toMyt } from '../../../domain';
import { eventProblem } from '../../../domain/events';
import { Button, errorBoxClass, inputClass } from '../../../ui';
import type { Staff } from '../../db/schema';
import { lastEvent, startEvent } from '../../services/events';
import { useApproval } from '../components/Approval';
import { useDeps } from '../DepsContext';

const field = `${inputClass} min-h-14 w-full text-xl`;

/** "Start your event": name, days, starting cash, and optionally the last event's menu. */
export function EventStart({ staff }: { staff: Staff }) {
  const deps = useDeps();
  const approval = useApproval(staff);
  const today = toMyt(deps.now()).dateISO;
  const [name, setName] = useState('');
  const [from, setFrom] = useState(today);
  const [to, setTo] = useState(today);
  const [cash, setCash] = useState(formatAmount(10000));
  const [copy, setCopy] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const previous = useLiveQuery(() => lastEvent(deps), [deps]);

  function submit(e: FormEvent) {
    e.preventDefault();
    const floatSen = parseRM(cash.trim() === '' ? '0' : cash);
    const details = { name, startsOn: from, endsOn: to, floatSen: floatSen ?? -1 };
    const problem = eventProblem(details);
    if (problem) return setError(problem);
    const copyFrom = copy && previous ? previous.id : undefined;
    // Copying a menu sets prices and brings in stock: the server asks for both, of the same person.
    approval.require(copyFrom ? ['stock_in', 'catalog'] : 'stock_in', (by) => {
      setBusy(true);
      setError(null);
      startEvent(deps, { ...details, staffId: staff.id, ...(copyFrom ? { copyFrom } : {}), ...(by ? { approvedBy: by.id } : {}) }).catch((err: unknown) => {
        setError(err instanceof Error ? err.message : 'Could not start the event');
        setBusy(false);
      });
    });
  }

  return (
    <form onSubmit={submit} className="mx-auto flex w-full max-w-xl flex-col gap-4 text-left">
      <h1 className="text-3xl font-bold text-ink">Start your event</h1>
      <p className="text-lg text-ink-2">A market, bazaar or pop-up. You can sell with no internet.</p>
      <label className="text-lg font-semibold text-ink-2">
        Event name
        <input className={field} value={name} maxLength={60} placeholder="Saturday night market" onChange={(e) => setName(e.target.value)} />
      </label>
      <div className="flex gap-3">
        <label className="flex-1 text-lg font-semibold text-ink-2">
          First day
          <input type="date" className={field} value={from} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label className="flex-1 text-lg font-semibold text-ink-2">
          Last day
          <input type="date" className={field} value={to} onChange={(e) => setTo(e.target.value)} />
        </label>
      </div>
      <label className="text-lg font-semibold text-ink-2">
        Cash you start each day with (RM)
        <input className={field} inputMode="decimal" value={cash} onChange={(e) => setCash(e.target.value)} />
      </label>
      {previous && (
        <label className="flex min-h-14 items-center gap-3 text-lg text-ink">
          <input type="checkbox" className="h-6 w-6" checked={copy} onChange={(e) => setCopy(e.target.checked)} />
          <span>Start from my last event's menu ({previous.name}): same items, prices and counts</span>
        </label>
      )}
      <p role="alert" className={`min-h-6 text-lg font-medium ${error ? errorBoxClass : ''}`}>
        {error}
      </p>
      <Button type="submit" variant="primary" size="xl" disabled={busy}>
        Start event
      </Button>
      {approval.dialog}
    </form>
  );
}
