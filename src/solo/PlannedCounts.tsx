// The guide's "how many did you bring?" step. Before there is an event the numbers are kept on the tablet and written to it when
// it starts; once one is running they are changed on the counter's Event screen.
import { useEffect, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { listSellable } from '../counter/services/catalog';
import { loadPlannedCounts, runningEvent, savePlannedCounts } from '../counter/services/events';
import { useDeps } from '../counter/ui/DepsContext';
import { storedCount } from '../domain/events';
import { Button, errorBoxClass, inputClass } from '../ui';

const big = 'min-h-14 text-xl font-semibold';

export function PlannedCounts({ onCounter }: { onCounter: () => void }) {
  const deps = useDeps();
  const event = useLiveQuery(() => runningEvent(deps), [deps]);
  const groups = useLiveQuery(() => listSellable(deps), [deps]);
  const [typed, setTyped] = useState<Record<string, string> | null>(null);
  const [message, setMessage] = useState<{ text: string; bad: boolean } | null>(null);
  useEffect(() => {
    let live = true;
    void loadPlannedCounts(deps).then((p) => live && setTyped(Object.fromEntries(Object.entries(p).map(([k, v]) => [k, String(v)]))));
    return () => {
      live = false;
    };
  }, [deps]);

  if (event === undefined || !groups || !typed) return null;
  if (event) {
    return (
      <>
        <p className="text-lg">
          Your event has started. Tap <strong>Go to the counter</strong>, then <strong>Event</strong> to type or change the numbers.
        </p>
        <Button variant="primary" className={big} onClick={onCounter}>Go to the counter</Button>
      </>
    );
  }
  const rows = groups.flatMap((g) =>
    g.items.flatMap(({ item, variants }) =>
      variants
        .filter((v) => !v.isClearance)
        .map((v) => ({ id: v.id, label: variants.length > 1 ? `${item.name} (${v.name})` : item.name, weighed: (v.soldBy ?? 'unit') !== 'unit' })),
    ),
  );
  if (rows.length === 0) return <p className="text-lg">Add your items first, then come back here.</p>;

  async function save() {
    const counts: Record<string, number> = {};
    for (const r of rows) {
      const text = (typed![r.id] ?? '').trim();
      if (text === '') continue;
      const n = Number(text);
      if (storedCount(n, r.weighed) === null) {
        return setMessage({ text: r.weighed ? `Type the weight of ${r.label} in kg, like 2.5` : 'Type whole numbers only, like 200', bad: true });
      }
      counts[r.id] = n;
    }
    await savePlannedCounts(deps, counts);
    setMessage({ text: 'Saved. The numbers go on your event when you start it.', bad: false });
  }

  return (
    <>
      <p className="text-lg">Type how many of each the whole stall brought (kg for items sold by weight). Leave one empty if you do not want to count it.</p>
      <ul className="max-h-96 overflow-y-auto">
        {rows.map((r) => (
          <li key={r.id} className="flex min-h-16 items-center gap-3 border-b border-line-soft py-2">
            <span className="min-w-0 flex-1 text-lg font-semibold">{r.label}</span>
            <input
              aria-label={`How many ${r.label} did you bring?`}
              className={`${inputClass} min-h-14 w-28 text-center text-xl`}
              inputMode={r.weighed ? 'decimal' : 'numeric'}
              placeholder={r.weighed ? 'kg' : ''}
              value={typed[r.id] ?? ''}
              onChange={(e) => {
                setMessage(null);
                setTyped({ ...typed, [r.id]: e.target.value });
              }}
            />
          </li>
        ))}
      </ul>
      <p role="status" className={`min-h-6 text-lg ${message?.bad ? errorBoxClass : 'text-live'}`}>{message?.text}</p>
      <Button variant="primary" data-guide="stock" className={big} onClick={() => void save()}>Save the numbers</Button>
    </>
  );
}
