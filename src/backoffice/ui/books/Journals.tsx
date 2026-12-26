import { useCallback, useEffect, useRef, useState } from 'react';
import { formatDateDMY } from '../../../domain';
import { Button, errorBoxClass } from '../../../ui';
import { entries, reverseEntry, saveJournal, type AccountRow, type BooksStatus, type Entry, type ManualLine } from '../../services/books';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { MoneyInput } from '../components/MoneyInput';
import { Panel } from '../components/Panel';
import { messageOf } from '../errors';
import { money } from './common';

interface Draft { account: string; debit: number | null; credit: number | null; key: number }

/** Accountant view only: make a journal entry, and see (and take back) entries of the period. */
export function Journals({
  status, rows, from, to, canWrite, onChanged,
}: {
  status: BooksStatus;
  rows: AccountRow[];
  from: string;
  to: string;
  canWrite: boolean;
  onChanged(): Promise<void>;
}) {
  const deps = useBoDeps();
  const next = useRef(2);
  const blank = (key: number): Draft => ({ account: '', debit: 0, credit: 0, key });
  const [lines, setLines] = useState<Draft[]>([blank(0), blank(1)]);
  const [date, setDate] = useState(status.today);
  const [reason, setReason] = useState('');
  const [list, setList] = useState<Entry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reversing, setReversing] = useState<string | null>(null);
  const [why, setWhy] = useState('');
  // One id per journal being written, so a second press of Save records it once.
  const request = useRef(deps.newId());

  const load = useCallback(async () => {
    try {
      setList(await entries(deps, from, to));
    } catch (e) {
      setError(messageOf(e));
    }
  }, [deps, from, to]);
  useEffect(() => {
    void load();
  }, [load]);

  const debit = lines.reduce((a, l) => a + (l.debit ?? 0), 0);
  const credit = lines.reduce((a, l) => a + (l.credit ?? 0), 0);
  const ready = reason.trim() !== '' && debit === credit && debit > 0
    && lines.every((l) => l.account && l.debit !== null && l.credit !== null && (l.debit > 0) !== (l.credit > 0));

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      await work();
      await load();
      await onChanged();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  const change = (key: number, patch: Partial<Draft>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  return (
    <>
      {canWrite ? (
        <Panel title="Journal entry">
          <div className="flex flex-wrap items-end gap-2">
            <Field label="Date">
              <input type="date" className={inputClass} value={date} max={status.today} onChange={(e) => setDate(e.target.value)} />
            </Field>
            <Field label="Reason">
              <input className={inputClass} maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} />
            </Field>
          </div>
          {lines.map((l, i) => (
            <div key={l.key} className="mt-2 flex flex-wrap items-end gap-2">
              <Field label={`Account, line ${i + 1}`}>
                <select className={inputClass} value={l.account} onChange={(e) => change(l.key, { account: e.target.value })}>
                  <option value="">Choose</option>
                  {rows.filter((r) => !r.hidden).map((r) => (
                    <option key={r.id} value={r.id}>{r.code} {r.name}</option>
                  ))}
                </select>
              </Field>
              <MoneyInput label={`Debit, line ${i + 1}`} value={l.debit} onChange={(v) => change(l.key, { debit: v })} />
              <MoneyInput label={`Credit, line ${i + 1}`} value={l.credit} onChange={(v) => change(l.key, { credit: v })} />
            </div>
          ))}
          <p className="mt-2 text-sm">Debits {money(debit)}, credits {money(credit)}.</p>
          <div className="mt-2 flex gap-2">
            <Button className="text-sm" disabled={lines.length >= 40} onClick={() => setLines((ls) => [...ls, blank((next.current += 1))])}>Add a line</Button>
            <Button
              variant="primary"
              disabled={!ready || busy}
              onClick={() =>
                void run(async () => {
                  const out: ManualLine[] = lines.map((l) => ({ account: l.account, debit_sen: l.debit ?? 0, credit_sen: l.credit ?? 0 }));
                  await saveJournal(deps, date, reason, out, request.current);
                  request.current = deps.newId();
                  setLines([blank((next.current += 1)), blank((next.current += 1))]);
                  setReason('');
                  setNote('Saved.');
                })
              }
            >
              Save entry
            </Button>
          </div>
        </Panel>
      ) : null}
      {error ? <p role="alert" className={errorBoxClass}>{error}</p> : null}
      {note ? <p role="status" className="text-success">{note}</p> : null}
      <Panel title="Entries of the period (newest first)">
        <ul className="flex flex-col text-sm">
          {list.slice(0, 100).map((e) => (
            <li key={e.id} className="border-t border-line py-2 first:border-t-0">
              <b>{e.no}</b> {formatDateDMY(e.date)} - {e.memo} ({e.by}){e.late ? ' - late' : ''}{e.reversed ? ' - reversed' : ''}
              <ul className="text-ink-2">
                {e.lines.map((l, i) => (
                  <li key={i}>
                    {l.code} {l.name}: {l.debitSen ? `debit ${money(l.debitSen)}` : `credit ${money(l.creditSen)}`}
                  </li>
                ))}
              </ul>
              {canWrite && (e.source === 'manual' || e.source === 'opening') && !e.reversed ? (
                reversing === e.id ? (
                  <div className="mt-1 flex flex-wrap items-end gap-2">
                    <Field label="Why reverse it">
                      <input className={inputClass} maxLength={200} value={why} onChange={(ev) => setWhy(ev.target.value)} />
                    </Field>
                    <Button disabled={busy || why.trim() === ''} onClick={() => void run(async () => { await reverseEntry(deps, e.id, why); setReversing(null); })}>
                      Reverse entry {e.no}
                    </Button>
                    <Button onClick={() => setReversing(null)}>Cancel</Button>
                  </div>
                ) : (
                  <Button className="mt-1 text-sm" aria-label={`Reverse ${e.no}`} onClick={() => { setReversing(e.id); setWhy(''); }}>Reverse</Button>
                )
              ) : null}
            </li>
          ))}
        </ul>
        {list.length === 0 ? <p className="text-ink-2">Nothing in this period.</p> : null}
        {list.length > 100 ? <p className="text-ink-2">Only the newest 100 are shown. Choose a shorter period to see others.</p> : null}
      </Panel>
    </>
  );
}
