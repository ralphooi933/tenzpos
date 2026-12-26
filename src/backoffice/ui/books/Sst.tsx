import { useEffect, useState } from 'react';
import { formatDateDMY } from '../../../domain';
import { Button } from '../../../ui';
import type { BooksStatus } from '../../services/books';
import { sstPeriod } from '../../services/booksPeriods';
import { sstSummary, type SstSummary } from '../../services/booksReports';
import { sstDue, sstFigures, sstTable } from '../../services/sstReturn';
import { tableHtml } from '../../services/statementHtml';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { Panel } from '../components/Panel';
import { paper, PaperButtons, useAction, type Paper } from './ArShared';
import { BooksPage, money, useBooksStatus } from './common';
import { StatementView } from './StatementView';

/** The figures for each two-month SST return. */
export function Sst({ output = paper() }: { output?: Paper }) {
  const { status, error } = useBooksStatus();
  return (
    <BooksPage
      title="SST summary"
      intro="The figures for your SST-02 return, two months at a time. Nothing is sent to the government from here."
      disclaimer
      status={status}
      error={error}
    >
      {status?.setUp ? <Period status={status} output={output} /> : null}
    </BooksPage>
  );
}

function Period({ status, output }: { status: BooksStatus; output: Paper }) {
  const deps = useBoDeps();
  const action = useAction();
  const [first, setFirst] = useState<1 | 2>(1);
  // The return being prepared is usually for the period that has just ended.
  const [back, setBack] = useState(1);
  const [data, setData] = useState<SstSummary | null>(null);
  const { from, to } = sstPeriod(status.today, first, back);
  const { run } = action;
  useEffect(() => {
    setData(null);
    void run(async () => setData(await sstSummary(deps, from, to)));
  }, [run, deps, from, to]);

  return (
    <>
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Your periods">
          <select className={inputClass} value={first} onChange={(e) => setFirst(Number(e.target.value) as 1 | 2)}>
            <option value={1}>January and February, March and April...</option>
            <option value={2}>February and March, April and May...</option>
          </select>
        </Field>
        <div className="flex items-center gap-2">
          <Button aria-label="Earlier" disabled={back >= 60} onClick={() => setBack(back + 1)}>&larr;</Button>
          <span className="min-w-44 text-center font-medium">{formatDateDMY(from)} to {formatDateDMY(to)}</span>
          <Button aria-label="Later" disabled={back === 0} onClick={() => setBack(back - 1)}>&rarr;</Button>
        </div>
      </div>
      {action.alert}
      {data ? (
        <>
          <p role="status" className="text-lg font-semibold">
            SST charged in this period: {money(sstFigures(data).outputSstSen)}. {to < status.today ? `File and pay by ${formatDateDMY(sstDue(to))}.` : 'The period is still running.'}
          </p>
          {from < data.startDate ? <p className="text-sm text-ink-2">Your books start on {formatDateDMY(data.startDate)}. Sales before that day are not all checked against the books.</p> : null}
          <Panel title={data.sstNo ? `SST number ${data.sstNo}` : 'Figures'}>
            {data.rows.length === 0 ? <p className="text-ink-2">No sales or invoices in this period.</p> : <StatementView table={sstTable(data)} />}
          </Panel>
          <PaperButtons html={() => tableHtml(sstTable(data), data.sstNo ? `SST number ${data.sstNo}` : '', 'Check these figures before filing.')} title={sstTable(data).title} output={output} />
        </>
      ) : null}
    </>
  );
}
