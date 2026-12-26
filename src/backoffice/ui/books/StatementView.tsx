import { Fragment, useEffect, useState } from 'react';
import { formatDateDMY } from '../../../domain';
import { Button } from '../../../ui';
import { behind, type Behind } from '../../services/booksReports';
import type { Table, TableRow } from '../../services/statementTables';
import { useBoDeps } from '../BoDepsContext';
import { useAction } from './ArShared';
import { money } from './common';

/** A statement on screen. Press a figure to see the records behind it. */
export function StatementView({ table }: { table: Table }) {
  const [open, setOpen] = useState<number | null>(null);
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <caption className="sr-only">{table.title}</caption>
        <thead>
          <tr>
            <th className="text-left"><span className="sr-only">What</span></th>
            {table.columns.map((c) => <th key={c} className="px-2 py-1 text-right font-semibold">{c}</th>)}
          </tr>
        </thead>
        <tbody>
          {table.rows.map((r, i) => (
            <Fragment key={i}>
              <Row row={r} columns={table.columns.length} open={open === i} onOpen={() => setOpen(open === i ? null : i)} />
              {open === i && r.behind ? <tr><td colSpan={table.columns.length + 1}><BehindList what={r} /></td></tr> : null}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Row({ row, columns, open, onOpen }: { row: TableRow; columns: number; open: boolean; onOpen(): void }) {
  if (row.style === 'head') {
    return <tr><th colSpan={columns + 1} className="pt-4 text-left text-xs font-bold uppercase tracking-wide text-ink-3">{row.label}</th></tr>;
  }
  return (
    <tr className={`border-t border-line ${row.style === 'total' ? 'font-bold' : ''}`}>
      <th className="py-1 text-left font-[inherit]">{row.label}</th>
      {Array.from({ length: columns }, (_, c) => {
        const v = row.values[c];
        return (
          <td key={c} className="px-2 text-right tabular-nums">
            {v === null || v === undefined ? null : c === 0 && row.behind ? (
              <button type="button" className="min-h-11 underline" aria-expanded={open} aria-label={`${row.label} ${money(v)}, show what is behind it`} onClick={onOpen}>
                {money(v)}
              </button>
            ) : money(v)}
          </td>
        );
      })}
    </tr>
  );
}

function BehindList({ what }: { what: TableRow }) {
  const deps = useBoDeps();
  const action = useAction();
  const [data, setData] = useState<Behind | null>(null);
  const [more, setMore] = useState(false);
  const load = (offset: number) => action.run(async () => {
    const b = what.behind!;
    const next = await behind(deps, b.accounts, b.from, b.to, offset);
    setData((d) => (offset && d ? { ...next, rows: [...d.rows, ...next.rows.slice(0, 200)] } : { ...next, rows: next.rows.slice(0, 200) }));
    setMore(next.rows.length > 200);
  });
  useEffect(() => {
    void load(0);
    // Once, when opened: `load` is new on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div className="my-2 rounded-xl border border-line p-3">
      {action.alert}
      {!data && !action.alert ? <p className="text-ink-2">Loading...</p> : null}
      {data && data.rows.length === 0 ? <p className="text-ink-2">Nothing is behind this figure.</p> : null}
      {data ? (
        <ul>
          {data.rows.map((r, i) => (
            <li key={i} className="flex justify-between gap-3 border-t border-line py-1 first:border-t-0">
              <span>{formatDateDMY(r.date)} {r.memo} <span className="text-ink-3">({r.account}, entry {r.no})</span></span>
              <span className="tabular-nums">{r.debitSen ? `${money(r.debitSen)} in` : `${money(r.creditSen)} out`}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {more ? <Button onClick={() => void load(data!.rows.length)}>Show more</Button> : null}
    </div>
  );
}
