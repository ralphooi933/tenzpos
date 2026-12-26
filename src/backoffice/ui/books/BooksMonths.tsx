import { useState } from 'react';
import { formatDateDMY } from '../../../domain';
import { Button, errorBoxClass } from '../../../ui';
import { lockMonth, setFinancialYear, unlockMonth, updateBooks, type BooksStatus } from '../../services/books';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { Panel } from '../components/Panel';
import { useShop } from '../ShopContext';
import { messageOf } from '../errors';
import { MONTHS } from './BooksOverview';
import { BooksPage, useBooksStatus } from './common';

/** The months from the start of the books to now, newest first, as `YYYY-MM-01`. */
export function monthsSince(start: string, today: string): string[] {
  const out: string[] = [];
  let [y, m] = [Number(today.slice(0, 4)), Number(today.slice(5, 7))];
  for (let i = 0; i < 120; i += 1) {
    const month = `${y}-${String(m).padStart(2, '0')}-01`;
    if (month.slice(0, 7) < start.slice(0, 7)) break;
    out.push(month);
    m -= 1;
    if (m === 0) {
      m = 12;
      y -= 1;
    }
  }
  return out;
}

export const monthName = (month: string): string => `${MONTHS[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;

/** The financial year, and locking finished months so their figures stop changing. */
export function BooksMonths() {
  const { status, setStatus, error } = useBooksStatus();
  return (
    <BooksPage
      title="Months and year"
      intro="Lock a month once you are happy with it, for example after sending it to your accountant. Anything that arrives late is then recorded in the next open month and marked."
      status={status}
      error={error}
    >
      {status?.setUp ? <Months status={status} setStatus={setStatus} /> : null}
    </BooksPage>
  );
}

function Months({ status, setStatus }: { status: BooksStatus; setStatus(s: BooksStatus): void }) {
  const deps = useBoDeps();
  const { readOnly } = useShop();
  const [asking, setAsking] = useState<{ month: string; lock: boolean; errors: boolean } | null>(null);
  const [reason, setReason] = useState('');
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const locked = new Set(status.locked ?? []);
  const off = readOnly || !status.available || busy;

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setFailure(null);
    try {
      await work();
    } catch (e) {
      const text = messageOf(e);
      if (asking?.lock && /could not be booked/.test(text)) setAsking({ ...asking, errors: true });
      setFailure(text);
    } finally {
      setBusy(false);
    }
  }

  const confirm = () =>
    run(async () => {
      if (!asking) return;
      let next: BooksStatus;
      if (asking.lock) {
        await updateBooks(deps);
        next = await lockMonth(deps, asking.month, reason, asking.errors);
        if (next.catchingUp) throw new Error('Older records are still being recorded. Try again in a moment.');
      } else {
        next = await unlockMonth(deps, asking.month, reason);
      }
      setStatus(next);
      setAsking(null);
      setReason('');
    });

  return (
    <>
      <Panel title="Financial year">
        <div className="max-w-xs">
          <Field label="Starts in">
            <select
              className={inputClass}
              value={status.fyStartMonth}
              disabled={off || !status.canJournal}
              onChange={(e) => void run(async () => setStatus(await setFinancialYear(deps, Number(e.target.value))))}
            >
              {MONTHS.map((m, i) => (
                <option key={m} value={i + 1}>{m}</option>
              ))}
            </select>
          </Field>
        </div>
        <p className="mt-2 text-sm text-ink-2">The current financial year began on {formatDateDMY(status.fyStart!)}.</p>
      </Panel>
      {failure ? <p role="alert" className={errorBoxClass}>{failure}</p> : null}
      <Panel title="Months">
        <ul className="flex flex-col">
          {monthsSince(status.startDate!, status.today).map((month) => {
            const isLocked = locked.has(month);
            const running = month.slice(0, 7) === status.today.slice(0, 7);
            return (
              <li key={month} className="border-t border-line py-2 first:border-t-0">
                <div className="flex items-center justify-between gap-3">
                  <span>
                    <b>{monthName(month)}</b> {isLocked ? '- locked' : running ? '- still running' : '- open'}
                  </span>
                  {isLocked ? (
                    <Button className="text-sm" aria-label={`Unlock ${monthName(month)}`} disabled={off || !status.canJournal}
                      onClick={() => { setAsking({ month, lock: false, errors: false }); setReason(''); }}>
                      Unlock
                    </Button>
                  ) : running ? null : (
                    <Button className="text-sm" aria-label={`Lock ${monthName(month)}`} disabled={off || !status.enabled}
                      onClick={() => { setAsking({ month, lock: true, errors: false }); setReason(''); }}>
                      Lock
                    </Button>
                  )}
                </div>
                {asking?.month === month ? (
                  <div className="mt-2 flex flex-wrap items-end gap-2">
                    <Field label={asking.lock ? 'Why lock it (a short note)' : 'Why unlock it'}>
                      <input className={inputClass} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
                    </Field>
                    <Button variant="primary" disabled={off || reason.trim() === ''} onClick={() => void confirm()}>
                      {asking.errors ? 'Lock anyway' : asking.lock ? 'Lock month' : 'Unlock month'}
                    </Button>
                    <Button onClick={() => { setAsking(null); setFailure(null); }}>Cancel</Button>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      </Panel>
    </>
  );
}
