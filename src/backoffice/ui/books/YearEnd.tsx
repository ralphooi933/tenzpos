import { useCallback, useEffect, useState } from 'react';
import { formatDateDMY } from '../../../domain';
import { Button } from '../../../ui';
import { updateBooks, type BooksStatus } from '../../services/books';
import { closeYear, financialYears, undoYear, type Year, type Years } from '../../services/booksReports';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { Panel } from '../components/Panel';
import { useShop } from '../ShopContext';
import { newRequestId, useAction } from './ArShared';
import { BooksPage, money, useBooksStatus } from './common';

/** Closing a finished financial year. */
export function YearEnd() {
  const { status, error } = useBooksStatus();
  return (
    <BooksPage
      title="Year end"
      intro="Once a financial year has ended and your accountant is happy, close it: its profit is moved to the profit you kept, and its months are locked. The reports show the same figures before and after."
      status={status}
      error={error}
    >
      {status?.setUp ? <List status={status} /> : null}
    </BooksPage>
  );
}

function List({ status }: { status: BooksStatus }) {
  const deps = useBoDeps();
  const action = useAction();
  const [years, setYears] = useState<Years | null>(null);
  const { run } = action;
  const load = useCallback(async () => setYears(await financialYears(deps)), [deps]);
  useEffect(() => {
    void run(load);
  }, [run, load]);

  return (
    <>
      {action.alert}
      {years && years.rows.length === 0 ? <p className="text-ink-2">No financial year has ended yet. Come back after the first one.</p> : null}
      {years?.rows.map((y) => <One key={y.fyEnd} year={y} isOwner={years.isOwner} canClose={years.canClose && status.enabled} onChanged={() => void run(load)} />)}
    </>
  );
}

function One({ year, isOwner, canClose, onChanged }: { year: Year; isOwner: boolean; canClose: boolean; onChanged(): void }) {
  const deps = useBoDeps();
  const { readOnly } = useShop();
  const action = useAction();
  const [requestId, setRequestId] = useState(newRequestId);
  const [asking, setAsking] = useState<'close' | 'undo' | null>(null);
  const [reason, setReason] = useState('');
  const done = () => {
    setAsking(null);
    setReason('');
    setRequestId(newRequestId());
    onChanged();
  };
  const close = () => action.run(async () => {
    await updateBooks(deps);
    const r = await closeYear(deps, year.fyEnd, requestId);
    if (r.catchingUp) throw new Error('Older records are still being recorded. Try again in a moment.');
    done();
  });
  const word = (sen: number) => (sen >= 0 ? `a profit of ${money(sen)}` : `a loss of ${money(-sen)}`);

  return (
    <Panel title={`Year ${formatDateDMY(year.fyStart)} to ${formatDateDMY(year.fyEnd)}`}>
      <p>
        {year.closed ? `Closed, with ${word(year.profitSen)}.` : `Not closed. It shows ${word(year.profitSen)}.`}
        {year.closed && year.leftSen !== 0 ? ` Records changed since: ${money(year.leftSen)} has not been moved yet.` : ''}
      </p>
      {year.lateCount > 0 ? (
        <p className="text-sm text-ink-2">{year.lateCount} records dated in this year arrived after it was closed. They are counted in the next open month ({money(year.lateSen)} of profit).</p>
      ) : null}
      {action.alert}
      {!readOnly && canClose ? (
        <div className="mt-2 flex flex-col gap-2">
          {asking === null ? (
            <div className="flex flex-wrap gap-2">
              {!year.closed || year.leftSen !== 0 ? <Button variant="primary" onClick={() => setAsking('close')}>{year.closed ? 'Update the close' : 'Close this year'}</Button> : null}
              {year.closed && isOwner ? <Button onClick={() => setAsking('undo')}>Undo the close</Button> : null}
            </div>
          ) : asking === 'close' ? (
            <>
              <p>Its months will be locked. Only the owner can undo this.</p>
              <div className="flex gap-2">
                <Button variant="primary" disabled={action.busy} onClick={() => void close()}>Yes, close it</Button>
                <Button onClick={() => setAsking(null)}>Back</Button>
              </div>
            </>
          ) : (
            <>
              <Field label="Why undo it"><input className={inputClass} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
              <div className="flex gap-2">
                <Button variant="primary" disabled={action.busy || !reason.trim()} onClick={() => void action.run(async () => { await undoYear(deps, year.fyEnd, reason); done(); })}>Undo the close</Button>
                <Button onClick={() => setAsking(null)}>Back</Button>
              </div>
            </>
          )}
        </div>
      ) : null}
    </Panel>
  );
}
