// The last setup step, shown on the counter itself: what to tap for a test sale, and "well done" after it.
import { useLiveQuery } from 'dexie-react-hooks';
import { useDeps } from '../counter/ui/DepsContext';
import { Button, Icon } from '../ui';
import { useEdition } from '../shared/useEdition';
import { loadProgress } from './guide';

export function TestSale({ onBack, onFinish }: { onBack: () => void; onFinish: () => void }) {
  const deps = useDeps();
  const event = useEdition() === 'event';
  const state = useLiveQuery(async () => {
    const p = await loadProgress(deps);
    if (!p.open || p.step !== 'sale') return null;
    return { sold: (await deps.db.sales.count()) > 0, shift: (await deps.db.shifts.filter((s) => s.closedAt === null).count()) > 0 };
  }, [deps]);
  if (!state) return null;
  return (
    <section aria-label="Test sale" className="m-2 flex flex-wrap items-center gap-3 rounded-2xl border-2 border-live bg-surface px-4 py-3 text-left text-ink print:hidden">
      <span aria-hidden="true" className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-live text-on-strong">
        <Icon name={state.sold ? 'check' : 'sell'} />
      </span>
      <p role="status" className="min-w-0 flex-1 text-lg">
        {state.sold ? (
          <><strong>Well done, your till works.</strong> To undo the test sale, tap Transaction, pick it and refund it.</>
        ) : state.shift ? (
          <><strong>Test sale:</strong> tap an item, tap <strong>Pay</strong>, then choose <strong>Cash</strong>.</>
        ) : (
          <><strong>Test sale:</strong> {event && <>tap <strong>No event today: just open the till</strong>, then </>}type the cash in your drawer, then tap <strong>Open shift</strong>.</>
        )}
      </p>
      {state.sold ? <Button variant="primary" onClick={onFinish} className="guide-here">Finish setup</Button> : <Button onClick={onBack}>Back to setup</Button>}
    </section>
  );
}
