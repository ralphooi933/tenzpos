import { useCallback, useEffect, useState } from 'react';
import { formatDateDMY } from '../../../domain';
import { Button, errorBoxClass } from '../../../ui';
import { openingBalances, saveOpening, type Opening } from '../../services/books';
import { useBoDeps } from '../BoDepsContext';
import { MoneyInput } from '../components/MoneyInput';
import { Panel } from '../components/Panel';
import { useShop } from '../ShopContext';
import { messageOf } from '../errors';
import { BooksPage, money, useBooksStatus } from './common';

interface Item { key: string; label: string; help?: string }

const HAVE: Item[] = [
  { key: 'cash', label: 'Cash in the till and at the shop' },
  { key: 'bank', label: 'Money in the business bank account' },
  { key: 'inventory', label: 'Stock of goods, at cost' },
  { key: 'ingredients', label: 'Stock of ingredients, at cost' },
  { key: 'receivables', label: 'Money customers owe you' },
  { key: 'equipment', label: 'Equipment, what it is worth' },
  { key: 'deposits_paid', label: 'Deposits you paid (rent, utilities)' },
];
const OWE: Item[] = [
  { key: 'payables', label: 'Money you owe suppliers' },
  { key: 'loans', label: 'Loans' },
  { key: 'deposits', label: 'Booking deposits you hold' },
  { key: 'store_credit', label: 'Store credit customers hold' },
  { key: 'sst', label: 'SST collected but not yet paid' },
  { key: 'capital', label: 'What the owner put into the business' },
];

/** What the business had and owed on the first day of the books. Every box may be left at zero and changed later. */
export function BooksOpening() {
  const { status, error, reload } = useBooksStatus();
  return (
    <BooksPage
      title="Opening balances"
      intro="What you had and owed on the first day of the books. Skip what you do not know; you can come back and change it."
      status={status}
      error={error}
    >
      {status?.setUp ? <Wizard start={status.startDate!} canSave={status.canJournal && status.available} onSaved={reload} /> : null}
    </BooksPage>
  );
}

function Wizard({ start, canSave, onSaved }: { start: string; canSave: boolean; onSaved(): Promise<void> }) {
  const deps = useBoDeps();
  const { readOnly } = useShop();
  const [data, setData] = useState<Opening | null>(null);
  const [amounts, setAmounts] = useState<Record<string, number | null>>({});
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const d = await openingBalances(deps);
      // What was saved before; otherwise what the tills know.
      const from = d.current ?? d.suggest;
      setAmounts(Object.fromEntries([...HAVE, ...OWE].map((i) => [i.key, from[i.key] ?? 0])));
      setData(d);
    } catch (e) {
      setError(messageOf(e));
    }
  }, [deps]);
  useEffect(() => {
    void load();
  }, [load]);

  const incomplete = Object.values(amounts).some((v) => v === null || v < 0);
  const sum = (items: Item[]) => items.reduce((a, i) => a + (amounts[i.key] ?? 0), 0);

  async function save() {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const r = await saveOpening(deps, Object.fromEntries(Object.entries(amounts).map(([k, v]) => [k, v ?? 0])));
      setNote(
        r.differenceSen === 0
          ? 'Saved. What you have equals what you owe plus what you put in.'
          : `Saved. There is a difference of ${money(Math.abs(r.differenceSen))}, kept in "Opening difference" for your accountant to look at.`,
      );
      await onSaved();
      await load();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  // What the opening cash would be if the till's first float is right.
  const typed = data?.current?.cash ?? 0;
  const till = data?.current && data.firstShift && typed + data.firstShift.sen >= 0 ? typed + data.firstShift.sen : null;
  // Paid out of the drawer (below zero) or put in, as written down here, before the till showed what it held.
  const between = till !== null ? data!.firstShift!.floatSen - till : 0;
  if (!data) return error ? <p role="alert" className={errorBoxClass}>{error}</p> : <p className="text-ink-2">Loading...</p>;
  const boxes = (items: Item[]) => (
    <div className="grid gap-3 sm:grid-cols-2">
      {items.map((i) => (
        <MoneyInput key={i.key} label={i.label} value={amounts[i.key] ?? null} onChange={(sen) => setAmounts((a) => ({ ...a, [i.key]: sen }))} />
      ))}
    </div>
  );
  return (
    <>
      <p className="text-sm">
        As at the start of {formatDateDMY(start)}. Stock, store credit and deposits are filled in from your till records where possible.
        {data.current ? ' These are the figures you saved; saving again replaces them.' : ''}
      </p>
      {till !== null ? (
        <div className="flex flex-col items-start gap-2 text-sm">
          <p>
            You typed {money(typed)} for cash, but {data.firstShift!.atStart ? 'the drawer held' : 'the till first opened with'}{' '}
            {money(data.firstShift!.floatSen)}{data.firstShift!.atStart ? ' when the books started' : ''}
            {between !== 0 ? `, and ${money(Math.abs(between))} was ${between < 0 ? 'paid from it' : 'put in'} before that` : ''}. The difference
            is kept in "Opening difference". If the typed cash was wrong, it should be {money(till)}.
          </p>
          <Button disabled={amounts.cash === till} onClick={() => setAmounts((a) => ({ ...a, cash: till }))}>Correct the cash to {money(till)}</Button>
          {amounts.cash === till ? <p>Now press Save opening balances.</p> : null}
        </div>
      ) : null}
      <Panel title="What you have">{boxes(HAVE)}</Panel>
      <Panel title="What you owe, and what you put in">{boxes(OWE)}</Panel>
      <p className="text-sm">
        You have {money(sum(HAVE))}. You owe and put in {money(sum(OWE))}. Difference {money(sum(HAVE) - sum(OWE))}.
      </p>
      {error ? <p role="alert" className={errorBoxClass}>{error}</p> : null}
      {note ? <p role="status" className="text-success">{note}</p> : null}
      <div>
        <Button variant="primary" disabled={!canSave || readOnly || busy || incomplete} onClick={() => void save()}>
          Save opening balances
        </Button>
      </div>
      {!canSave ? <p className="text-sm text-ink-2">Only the owner or the accountant can save these.</p> : null}
    </>
  );
}
