import { useCallback, useEffect, useState } from 'react';
import { formatDateDMY } from '../../../domain';
import { Button } from '../../../ui';
import { accountDetail, accounts, entries, type AccountRow, type BooksStatus, type Entry } from '../../services/books';
import { balanceSheet, cashFlow, profitAndLoss } from '../../services/booksReports';
import { periodOf, type PeriodKind, type Span } from '../../services/booksPeriods';
import { cashWords, profitWords, sheetWords } from '../../services/booksWords';
import { tableHtml } from '../../services/statementHtml';
import { cashTable, journalTable, ledgerTable, plTable, sheetTable, trialTable, type Table } from '../../services/statementTables';
import type { BoDeps } from '../../deps';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { Panel } from '../components/Panel';
import { paper, PaperButtons, useAction, type Paper } from './ArShared';
import { BooksPage, money, useBooksStatus } from './common';
import { StatementView } from './StatementView';

const KINDS = [
  ['pl', 'Profit and loss: did you make money?'],
  ['balance', 'Balance sheet: what you have and owe'],
  ['cash', 'Cash flow: where the money went'],
  ['trial', 'Trial balance'],
  ['ledger', 'One account in detail (general ledger)'],
  ['journal', 'Every entry (journal)'],
] as const;
type Kind = (typeof KINDS)[number][0];

/** The financial statements. */
export function Statements({ output = paper() }: { output?: Paper }) {
  const { status, error } = useBooksStatus();
  return (
    <BooksPage title="Reports" intro="Worked out from your books. Press a figure to see what is behind it." disclaimer status={status} error={error}>
      {status?.setUp ? <Report status={status} output={output} /> : null}
    </BooksPage>
  );
}

interface Loaded { table: Table; words: string }

/** Reads what the chosen report needs and makes its table and sentence. Null while no account is chosen for the ledger. */
async function readReport(
  deps: BoDeps,
  kind: Kind,
  { from, to, before, accountId, status }: { from: string; to: string; before: Span; accountId: string; status: BooksStatus },
  chart: Promise<AccountRow[]>,
): Promise<Loaded | null> {
  const ids = (rows: AccountRow[], f: (a: AccountRow) => boolean) => rows.filter(f).map((a) => a.id);
  const profitAccounts = async () => ids(await chart, (a) => a.type === 'income' || a.type === 'cost_of_sales' || a.type === 'expense');
  switch (kind) {
    case 'pl': {
      const p = await profitAndLoss(deps, from, to, before);
      return { table: plTable(p), words: profitWords(p) };
    }
    case 'balance': {
      // Today is as far as a balance can go.
      const s = await balanceSheet(deps, to < status.today ? to : status.today, before.to);
      return { table: sheetTable(s.now, s.before, await profitAccounts(), status.startDate), words: sheetWords(s.now) };
    }
    case 'cash': {
      const c = await cashFlow(deps, from, to);
      const keyed = async (key: string) => ids(await chart, (a) => a.systemKey === key);
      return { table: cashTable(c, await profitAccounts(), await keyed('depreciation'), await keyed('asset_disposal')), words: cashWords(c) };
    }
    case 'trial':
      return { table: trialTable(await chart, from, to), words: 'Every account and its balance. The two totals are always the same.' };
    case 'journal': {
      const all: Entry[] = [];
      // The screen stops after 500 entries; the export for the accountant has everything.
      for (;;) {
        const next = await entries(deps, from, to, all.length);
        all.push(...next);
        if (next.length < 100 || all.length > 500) break;
      }
      return { table: journalTable(all.slice(0, 500), from, to), words: all.length > 500 ? 'Only the first 500 entries are shown. Choose a shorter period, or use the export for your accountant.' : `${all.length} entries.` };
    }
    case 'ledger': {
      if (!accountId) return null;
      const d = await accountDetail(deps, accountId, from, to);
      // One line more than is shown tells that there are more.
      const more = d.rows.length > 200;
      const closing = d.rows.length ? d.rows[d.rows.length - 1]!.balanceSen : d.openingSen;
      return { table: ledgerTable({ ...d, rows: d.rows.slice(0, 200) }, from, to), words: `This account ${more ? 'shows its first 200 lines' : `ends the period at ${money(closing)}`}.` };
    }
  }
}

function Report({ status, output }: { status: BooksStatus; output: Paper }) {
  const deps = useBoDeps();
  const action = useAction();
  const [kind, setKind] = useState<Kind>('pl');
  const [period, setPeriod] = useState<PeriodKind>('month');
  const [back, setBack] = useState(0);
  const [accountId, setAccount] = useState('');
  const [list, setList] = useState<AccountRow[]>([]);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const fy = status.fyStartMonth ?? 1;
  const span = periodOf(period, status.today, fy, back);
  const before = periodOf(period, status.today, fy, back + 1);
  const { from, to } = span;
  const { run } = action;

  const load = useCallback(async (): Promise<Loaded | null> => {
    // The accounts feed the account picker whichever report is shown, so they are read alongside it.
    const chart = accounts(deps, from, to).then((rows) => {
      setList(rows);
      return rows;
    });
    const [, report] = await Promise.all([chart, readReport(deps, kind, { from, to, before, accountId, status }, chart)]);
    return report;
    // `before` follows from the other values.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deps, kind, from, to, accountId, status.today, status.startDate]);

  useEffect(() => {
    setLoaded(null);
    void run(async () => setLoaded(await load()));
  }, [run, load]);

  return (
    <>
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Report">
          <select className={inputClass} value={kind} onChange={(e) => setKind(e.target.value as Kind)}>
            {KINDS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
          </select>
        </Field>
        <Field label="Period">
          <select className={inputClass} value={period} onChange={(e) => { setPeriod(e.target.value as PeriodKind); setBack(0); }}>
            <option value="month">Month</option>
            <option value="quarter">Quarter</option>
            <option value="year">Financial year</option>
          </select>
        </Field>
        <Stepper span={span} back={back} onBack={setBack} />
      </div>
      {kind === 'ledger' ? (
        <Field label="Account">
          <select className={inputClass} value={accountId} onChange={(e) => setAccount(e.target.value)}>
            <option value="">Choose an account</option>
            {list.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}
          </select>
        </Field>
      ) : null}
      {action.alert}
      {loaded ? (
        <>
          <p role="status" className="text-lg font-semibold">{loaded.words}</p>
          <Panel title={loaded.table.title}>
            <StatementView key={`${loaded.table.title}-${kind}`} table={loaded.table} />
          </Panel>
          <PaperButtons html={() => tableHtml(loaded.table, '', loaded.words)} title={loaded.table.title} output={output} />
        </>
      ) : action.busy ? <p className="text-ink-2">Working it out...</p> : null}
    </>
  );
}

function Stepper({ span, back, onBack }: { span: Span; back: number; onBack(n: number): void }) {
  return (
    <div className="flex items-center gap-2">
      <Button aria-label="Earlier" disabled={back >= 120} onClick={() => onBack(back + 1)}>&larr;</Button>
      <span className="min-w-44 text-center font-medium">{formatDateDMY(span.from)} to {formatDateDMY(span.to)}</span>
      <Button aria-label="Later" disabled={back === 0} onClick={() => onBack(back - 1)}>&rarr;</Button>
    </div>
  );
}
