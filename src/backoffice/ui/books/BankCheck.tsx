import { useState } from 'react';
import { formatDateDMY } from '../../../domain';
import { Button } from '../../../ui';
import {
  bankCheck, bankLabel, matchLines, removeUpload, saveStatementBalance, unmatchLine, type BankCheck as Check, type MoneyOverview,
} from '../../services/moneyBooks';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { MoneyInput } from '../components/MoneyInput';
import { Panel } from '../components/Panel';
import { UnmatchedLine } from './BankLineSort';
import { BankUpload } from './BankUpload';
import { money } from './common';
import { Messages, MoneyPage, useAction, useLoad, useRequestId } from './moneyCommon';

export function BankCheckScreen() {
  return (
    <MoneyPage title="Check the bank" intro="Upload the statement from your bank and see whether the bank and the books agree.">
      {({ overview, canWrite }) => <Body overview={overview} canWrite={canWrite} />}
    </MoneyPage>
  );
}

/** The last day of the month, or today while it is still running. */
export function monthEnd(month: string, today: string): string {
  const [y, m] = month.split('-').map(Number);
  const end = new Date(Date.UTC(y!, m!, 0)).toISOString().slice(0, 10);
  return end > today ? today : end;
}

function Body({ overview, canWrite }: { overview: MoneyOverview; canWrite: boolean }) {
  const [bankId, setBankId] = useState(overview.banks[0]?.id ?? '');
  const [month, setMonth] = useState(overview.today.slice(0, 7));
  const [version, setVersion] = useState(0);
  if (overview.banks.length === 0) {
    return <p>Add your bank account first, on <a className="underline" href="#/books/money">Bank and petty cash</a>.</p>;
  }
  return (
    <>
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Bank account">
          <select className={`${inputClass} min-h-11`} value={bankId} onChange={(e) => setBankId(e.target.value)}>
            {overview.banks.map((b) => (
              <option key={b.id} value={b.id}>{bankLabel(b)}</option>
            ))}
          </select>
        </Field>
        <Field label="Month">
          <input type="month" className={inputClass} max={overview.today.slice(0, 7)} value={month} onChange={(e) => setMonth(e.target.value)} />
        </Field>
      </div>
      <BankUpload key={bankId} bankId={bankId} canWrite={canWrite} onDone={() => setVersion((n) => n + 1)} />
      {overview.setUp && month ? (
        <Month key={`${bankId}-${month}`} overview={overview} bankId={bankId} date={monthEnd(month, overview.today)} canWrite={canWrite} version={version} />
      ) : (
        <p>Start bookkeeping to compare the statement with the books. <a className="underline" href="#/books">Start it on the Overview screen.</a></p>
      )}
    </>
  );
}

function Month({
  overview, bankId, date, canWrite, version,
}: {
  overview: MoneyOverview;
  bankId: string;
  date: string;
  canWrite: boolean;
  version: number;
}) {
  const deps = useBoDeps();
  const { data, error, reload } = useLoad(() => bankCheck(deps, bankId, date), `check-${version}`);
  const action = useAction();
  if (!data) return <Messages error={error} />;
  const difference = data.statementSen === null ? null : data.adjustedSen - data.statementSen;
  const change = (work: () => Promise<unknown>) =>
    action.run(async () => {
      await work();
      await reload();
    });

  return (
    <>
      <Messages error={error ?? action.error} />
      <Result data={data} difference={difference} date={date} />
      <StatementBalance key={String(data.statementSen ?? data.fileBalanceSen)} data={data} bankId={bankId} date={date} canWrite={canWrite} onSaved={reload} />
      {data.suggestions.length > 0 ? <Suggestions data={data} disabled={!canWrite || action.busy} onMatch={(pairs) => void change(() => matchLines(deps, pairs))} /> : null}
      {data.bankLines.length > 0 ? (
        <Panel title="On the statement, not yet in the books">
          <ul>
            {data.bankLines.map((l) => (
              <UnmatchedLine key={l.id} line={l} data={data} overview={overview} bankId={bankId} canWrite={canWrite} onDone={reload} />
            ))}
          </ul>
        </Panel>
      ) : null}
      {data.bookLines.length > 0 ? (
        <Panel title="In the books, not on the statement">
          <p className="text-sm text-ink-2">Often the bank has not shown them yet, for example a cheque not yet cashed.</p>
          <ul>
            {data.bookLines.map((l) => (
              <li key={l.id} className="border-t border-line py-1 text-sm">
                {formatDateDMY(l.date)} <b>{money(l.sen)}</b> {l.memo}
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}
      {data.matched.length > 0 ? (
        <Panel title="Matched this month">
          <ul>
            {data.matched.map((l) => (
              <li key={l.id} className="flex flex-wrap items-center justify-between gap-2 border-t border-line py-1 text-sm">
                <span>{formatDateDMY(l.date)} <b>{money(l.sen)}</b> {l.description}</span>
                {canWrite ? <Button className="text-sm" disabled={action.busy} onClick={() => void change(() => unmatchLine(deps, l.id))}>Undo match</Button> : null}
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}
      {data.uploads.length > 0 ? (
        <Panel title="Uploads">
          <ul>
            {data.uploads.map((u) => (
              <li key={u.batchId} className="flex flex-wrap items-center justify-between gap-2 border-t border-line py-1 text-sm">
                <span>{u.lines} lines, {formatDateDMY(u.from)} to {formatDateDMY(u.to)}</span>
                {canWrite ? <Button className="text-sm" disabled={action.busy} onClick={() => void change(() => removeUpload(deps, u.batchId))}>Take this upload out</Button> : null}
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}
    </>
  );
}

/** Statement lines and book entries that look like the same money, to confirm one by one or together. */
function Suggestions({ data, disabled, onMatch }: { data: Check; disabled: boolean; onMatch(pairs: Array<{ bankLineId: string; journalLineIds: string[] }>): void }) {
  const pair = (s: Check['suggestions'][number]) => ({ bankLineId: s.bankLineId, journalLineIds: [s.journalLineId] });
  return (
    <Panel
      title={`${data.suggestions.length} likely matches`}
      action={<Button variant="primary" disabled={disabled} onClick={() => onMatch(data.suggestions.map(pair))}>Confirm all</Button>}
    >
      <ul>
        {data.suggestions.map((s) => {
          const line = data.bankLines.find((l) => l.id === s.bankLineId)!;
          const book = data.bookLines.find((l) => l.id === s.journalLineId)!;
          return (
            <li key={s.bankLineId} className="flex flex-wrap items-center justify-between gap-2 border-t border-line py-2 first:border-t-0">
              <span className="text-sm">
                <b>{money(line.sen)}</b> bank: {formatDateDMY(line.date)} {line.description}
                <span className="block text-ink-2">books: {formatDateDMY(book.date)} {book.memo}</span>
              </span>
              <Button disabled={disabled} onClick={() => onMatch([pair(s)])}>Confirm</Button>
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}

function Result({ data, difference, date }: { data: Check; difference: number | null; date: string }) {
  const agree = difference === 0 && data.bankOnlyCount === 0;
  return (
    <div role="status" className={`rounded-2xl border p-4 ${agree ? 'border-success' : 'border-line'} bg-surface`}>
      <p className={`text-xl font-bold ${agree ? 'text-success' : ''}`}>
        {difference === null
          ? 'Enter the balance on your statement to check.'
          : agree
            ? 'The bank and the books agree.'
            : 'The bank and the books do not agree yet.'}
      </p>
      <p className="mt-1 text-sm">
        On {formatDateDMY(date)} the books have {money(data.booksSen)}
        {data.bookOnlySen !== 0 ? `, of which ${money(data.bookOnlySen)} is not on the statement yet` : ''}.
        {data.statementSen !== null ? ` The statement shows ${money(data.statementSen)}.` : ''}
      </p>
      {data.bankOnlyCount > 0 ? <p className="text-sm">{data.bankOnlyCount} statement lines are not in the books yet.</p> : null}
      {difference !== null && !agree ? <p className="text-sm font-semibold">Difference: {money(difference)}</p> : null}
    </div>
  );
}

function StatementBalance({
  data, bankId, date, canWrite, onSaved,
}: {
  data: Check;
  bankId: string;
  date: string;
  canWrite: boolean;
  onSaved(): Promise<void>;
}) {
  const deps = useBoDeps();
  const start = data.statementSen ?? data.fileBalanceSen;
  const [amount, setAmount] = useState<number | null>(start === null ? null : Math.abs(start));
  const [overdrawn, setOverdrawn] = useState((start ?? 0) < 0);
  const [requestId, next] = useRequestId({ amount, overdrawn, date, bankId });
  const action = useAction();
  return (
    <Panel title="Balance on the statement">
      <div className="flex flex-wrap items-end gap-3">
        <MoneyInput label={`Closing balance on ${formatDateDMY(date)} (RM)`} value={amount} onChange={setAmount} />
        <label className="flex items-center gap-2 pb-3 text-sm">
          <input type="checkbox" checked={overdrawn} onChange={(e) => setOverdrawn(e.target.checked)} />
          Overdrawn
        </label>
        <Button
          disabled={!canWrite || action.busy || amount === null}
          onClick={() =>
            void action.run(async () => {
              await saveStatementBalance(deps, requestId, bankId, date, overdrawn ? -amount! : amount!);
              next();
              await onSaved();
            })
          }
        >
          That is what the statement says
        </Button>
      </div>
      {data.statementSen === null && data.fileBalanceSen !== null ? (
        <p className="mt-1 text-xs text-ink-2">Filled in from the file. Check it against the statement.</p>
      ) : null}
      <Messages error={action.error} />
    </Panel>
  );
}
