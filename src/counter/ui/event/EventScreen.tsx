import { useEffect, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { formatDateDMY, formatRM, toMyt } from '../../../domain';
import { countText, storedCount, type EventItem } from '../../../domain/events';
import { Button, errorBoxClass, inputClass, Panel } from '../../../ui';
import type { Staff } from '../../db/schema';
import { listSellable } from '../../services/catalog';
import { eventDayNumber, loadPlannedCounts, runningEvent, setBrought } from '../../services/events';
import { useApproval } from '../components/Approval';
import { useDeps } from '../DepsContext';
import { EndEventButton } from './EndEventButton';
import { EventStart } from './EventStart';
import { useEventStock } from './EventStockContext';

/** The counter's Event screen: the day, "what did you bring?", what is left, and closing the day or the event. */
export function EventScreen({ staff, onCloseDay }: { staff: Staff; onCloseDay: () => void }) {
  const deps = useDeps();
  const approval = useApproval(staff);
  const event = useLiveQuery(() => runningEvent(deps), [deps]);
  const groups = useLiveQuery(() => listSellable(deps), [deps]);
  const items = useLiveQuery<EventItem[]>(
    () => (event ? deps.db.eventItems.where('eventId').equals(event.id).toArray() : Promise.resolve([])),
    [deps, event?.id],
  );
  const stock = useEventStock();
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; bad: boolean } | null>(null);
  // Numbers typed in the setup guide and not written yet (the event was started from the back office): one tap saves them.
  useEffect(() => {
    let live = true;
    void loadPlannedCounts(deps).then((p) => {
      if (live) setTyped((t) => ({ ...Object.fromEntries(Object.entries(p).map(([k, v]) => [k, String(v)])), ...t }));
    });
    return () => {
      live = false;
    };
  }, [deps]);

  if (event === undefined || !groups || !items) return null;
  if (event === null) {
    return (
      <section className="p-6">
        <EventStart staff={staff} />
      </section>
    );
  }

  const rows = groups.flatMap((g) =>
    g.items.flatMap(({ item, variants }) =>
      variants
        .filter((v) => !v.isClearance)
        .map((v) => ({ id: v.id, label: variants.length > 1 ? `${item.name} (${v.name})` : item.name, price: v.priceSen, weighed: (v.soldBy ?? 'unit') !== 'unit' })),
    ),
  );
  const brought = new Map(items.map((i) => [i.variantId, i.brought]));

  function save() {
    setMessage(null);
    const counts: Array<{ variantId: string; brought: number }> = [];
    for (const [variantId, text] of Object.entries(typed)) {
      if (text.trim() === '') continue;
      const n = Number(text);
      const weighed = rows.find((r) => r.id === variantId)?.weighed ?? false;
      if (storedCount(n, weighed) === null) {
        return setMessage({ text: weighed ? 'Type the weight in kg, like 2.5' : 'Type whole numbers only, like 200', bad: true });
      }
      counts.push({ variantId, brought: n });
    }
    if (counts.length === 0) return setMessage({ text: 'Type how many you brought first', bad: true });
    // Lowering a count takes stock out of the books, which needs the wastage permission as well.
    const lowers = counts.some((c) => storedCount(c.brought, rows.find((r) => r.id === c.variantId)?.weighed ?? false)! < (brought.get(c.variantId) ?? 0));
    approval.require(lowers && approval.can('stock_in') ? 'markdown_wastage' : 'stock_in', (by) => {
      setBusy(true);
      setBrought(deps, { counts, staffId: staff.id, ...(by ? { approvedBy: by.id } : {}) })
        .then(() => {
          setTyped({});
          setMessage({ text: 'Saved', bad: false });
        })
        .catch((e: unknown) => setMessage({ text: e instanceof Error ? e.message : 'Could not save', bad: true }))
        .finally(() => setBusy(false));
    });
  }

  return (
    <section className="mx-auto max-w-3xl p-6">
      <h1 className="text-3xl font-bold text-ink">{event.name}</h1>
      <p className="mb-4 text-lg text-ink-2">
        Day {eventDayNumber(event, toMyt(deps.now()).dateISO)} · {formatDateDMY(event.startsOn)} to {formatDateDMY(event.endsOn)}
      </p>
      <div className="mb-6 flex flex-wrap gap-3">
        <Button variant="primary" size="lg" onClick={onCloseDay} className="text-lg">
          Close today: count the cash
        </Button>
        <EndEventButton staff={staff} shiftOpen />
      </div>
      <Panel className="p-5">
        <h2 className="text-2xl font-bold text-ink">What did you bring?</h2>
        <p className="mb-4 text-lg text-ink-2">
          Type how many of each item the whole stall brought (kg for items sold by weight), not only what is with this tablet. It counts
          down as you sell, and typing a new number corrects the old one. Leave an item empty if you do not want to count it.
        </p>
        {rows.length === 0 && <p className="text-lg text-ink-2">Add your items on the Sell screen first.</p>}
        <ul>
          {rows.map((r) => {
            const s = stock[r.id];
            return (
              <li key={r.id} className="flex min-h-16 items-center gap-3 border-b border-line-soft py-2">
                <span className="min-w-0 flex-1 text-lg text-ink">
                  <span className="block font-semibold">{r.label}</span>
                  <span className="text-base text-ink-3">{formatRM(r.price)}</span>
                </span>
                {s && (
                  <span data-testid={`left-${r.id}`} className={`text-lg font-bold ${s.soldOut ? 'text-danger' : s.low ? 'text-warn' : 'text-ink-2'}`}>
                    {s.soldOut ? 'Sold out' : `${countText(s.left, r.weighed)} left`}
                  </span>
                )}
                <input
                  aria-label={`How many ${r.label} did you bring?`}
                  className={`${inputClass} min-h-14 w-28 text-center text-xl`}
                  inputMode={r.weighed ? 'decimal' : 'numeric'}
                  placeholder={brought.get(r.id) === null || brought.get(r.id) === undefined ? (r.weighed ? 'kg' : '') : countText(brought.get(r.id)!, r.weighed)}
                  value={typed[r.id] ?? ''}
                  onChange={(e) => setTyped((t) => ({ ...t, [r.id]: e.target.value }))}
                />
              </li>
            );
          })}
        </ul>
        <p role="alert" className={`my-3 min-h-6 text-lg font-medium ${message?.bad ? errorBoxClass : 'text-success'}`}>
          {message?.text}
        </p>
        <Button variant="primary" size="xl" disabled={busy} onClick={save} className="w-full">
          Save counts
        </Button>
      </Panel>
      {approval.dialog}
    </section>
  );
}
