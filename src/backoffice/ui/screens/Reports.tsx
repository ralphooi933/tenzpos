import { has } from '../../../shared/mode';
import { useEffect, useState } from 'react';
import { formatDateDMY } from '../../../domain';
import { formatRM } from '../../../domain/money';
import { DateField } from '../../../shared/DateField';
import { Button, errorBoxClass } from '../../../ui';
import { todayMyt } from '../../format';
import {
  addDays, checkRange, loadReport, previousRange, reportCsv, REPORT_GROUPS, REPORTS, reportWorkbook, truncatedNote,
  type ReportColumn, type ReportDef, type ReportResult,
} from '../../services/reportLibrary';
import { useBoDeps } from '../BoDepsContext';
import { downloadBlob, type Download } from '../download';
import { dateBoxClass } from '../components/Field';
import { OutletPicker } from '../components/OutletPicker';
import { useOutlets } from '../useOutlets';
import { reasonOf } from '../errors';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function show(column: ReportColumn, v: unknown): string {
  if (v === null || v === undefined || v === '') return '';
  if (column.type === 'money') return formatRM(Number(v));
  if (column.type === 'date') return formatDateDMY(String(v));
  if (column.type === 'pct') return `${Number(v)}%`;
  if (column.type === 'int' || column.type === 'num') return Number(v).toLocaleString('en-MY', { maximumFractionDigits: 3 });
  return String(v);
}

const isNumber = (c: ReportColumn): boolean => c.type !== 'text' && c.type !== 'date';

function ReportTable({ result }: { result: ReportResult }) {
  const hasTotals = result.columns.some((c) => result.totals[c.key] !== undefined && result.totals[c.key] !== null);
  return (
    <div className="mt-3 overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead>
          <tr className="border-b border-line text-xs uppercase tracking-wide text-ink-3">
            {result.columns.map((c) => (
              <th key={c.key} className={`whitespace-nowrap px-2 py-2 font-medium ${isNumber(c) ? 'text-right' : ''}`}>{c.label}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {result.rows.map((r, i) => (
            <tr key={i} className="border-b border-line-soft">
              {result.columns.map((c) => (
                <td key={c.key} className={`px-2 py-2 ${isNumber(c) ? 'whitespace-nowrap text-right tabular-nums' : ''}`}>{show(c, r[c.key])}</td>
              ))}
            </tr>
          ))}
        </tbody>
        {hasTotals ? (
          <tfoot>
            <tr className="font-semibold">
              {result.columns.map((c, i) => (
                <td key={c.key} className={`whitespace-nowrap px-2 py-2 ${isNumber(c) ? 'text-right tabular-nums' : ''}`}>
                  {i === 0 ? 'Total' : show(c, result.totals[c.key])}
                </td>
              ))}
            </tr>
          </tfoot>
        ) : null}
      </table>
    </div>
  );
}

function ReportPage({ def, onBack, download }: { def: ReportDef; onBack(): void; download: Download }) {
  const deps = useBoDeps();
  const outlets = useOutlets();
  const today = todayMyt(deps);
  const [from, setFrom] = useState(addDays(today, -6));
  const [to, setTo] = useState(today);
  const [outletId, setOutletId] = useState<string | null>(null);
  const [compare, setCompare] = useState(false);
  const [result, setResult] = useState<ReportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const range = def.snapshot ? { from: today, to: today } : { from, to };

  useEffect(() => {
    let live = true;
    setResult(null);
    setError(null);
    setNote(null);
    loadReport(deps, def, range, { outletId, compare }).then(
      (r) => live && setResult(r),
      (e: unknown) => live && setError(reasonOf(e)),
    );
    return () => {
      live = false;
    };
    // range is made from from/to (or today for a snapshot).
  }, [deps, def, range.from, range.to, outletId, compare]);

  const preset = (f: string, t: string) => () => {
    setFrom(f);
    setTo(t);
  };
  const monthStart = `${today.slice(0, 8)}01`;
  const lastMonthEnd = addDays(monthStart, -1);

  let comparedWith: string | null = null;
  if (compare && def.compare) {
    try {
      checkRange(range);
      const p = previousRange(range);
      comparedWith = `Compared with ${formatDateDMY(p.from)} to ${formatDateDMY(p.to)}.`;
    } catch {
      comparedWith = null;
    }
  }

  async function exportFile(kind: 'xlsx' | 'csv') {
    if (!result) return;
    setError(null);
    try {
      const span = def.snapshot ? today : `${range.from}_to_${range.to}`;
      const name = `${def.id.replace(/_/g, '-')}_${span}.${kind}`;
      const blob =
        kind === 'csv'
          ? new Blob([reportCsv(result)], { type: 'text/csv;charset=utf-8' })
          : new Blob([(await reportWorkbook(result, {
              title: def.title,
              period: def.snapshot ? `As of ${formatDateDMY(today)}` : `${formatDateDMY(range.from)} to ${formatDateDMY(range.to)}`,
              outlet: def.noOutlet || !outletId ? 'All outlets' : (outlets?.nameOf(outletId) ?? ''),
            })) as BlobPart], { type: XLSX_TYPE });
      if ((await download(name, blob)) === false) return;
      setNote(`Downloaded ${name}.`);
    } catch (e) {
      setError(reasonOf(e));
    }
  }

  return (
    <section>
      <Button variant="secondary" onClick={onBack}>All reports</Button>
      <h1 className="mt-3 text-[26px] font-[750] tracking-tight">{def.title}</h1>
      <p className="mt-1 max-w-2xl text-sm text-ink-2">{def.about}</p>
      <div className="mt-3 flex flex-wrap items-end gap-3">
        {def.snapshot ? null : (
          <>
            <div className="flex flex-col gap-1">
              <span className="text-sm font-medium text-ink-2">From</span>
              <DateField aria-label="From date" value={from} onChange={setFrom} className={dateBoxClass} />
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-sm font-medium text-ink-2">To</span>
              <DateField aria-label="To date" value={to} onChange={setTo} className={dateBoxClass} />
            </div>
          </>
        )}
        {def.noOutlet ? null : <OutletPicker outlets={outlets} value={outletId} onChange={setOutletId} />}
        <Button variant="secondary" onClick={() => void exportFile('xlsx')} disabled={!result || result.rows.length === 0}>Export to Excel</Button>
        <Button variant="secondary" onClick={() => void exportFile('csv')} disabled={!result || result.rows.length === 0}>Export to CSV</Button>
      </div>
      {def.snapshot ? null : (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Button variant="secondary" onClick={preset(today, today)}>Today</Button>
          <Button variant="secondary" onClick={preset(addDays(today, -6), today)}>Last 7 days</Button>
          <Button variant="secondary" onClick={preset(monthStart, today)}>This month</Button>
          <Button variant="secondary" onClick={preset(`${lastMonthEnd.slice(0, 8)}01`, lastMonthEnd)}>Last month</Button>
          {def.compare ? (
            <label className="flex min-h-12 items-center gap-2 text-sm text-ink-2">
              <input type="checkbox" className="h-5 w-5" checked={compare} onChange={(e) => setCompare(e.target.checked)} />
              Compare with the previous period
            </label>
          ) : null}
          <span className="text-sm text-ink-3">Up to 366 days per run.</span>
        </div>
      )}
      {comparedWith ? <p className="mt-2 text-sm text-ink-2">{comparedWith}</p> : null}
      {error ? <p role="alert" className={`mt-2 ${errorBoxClass}`}>{error}</p> : null}
      {note ? <p role="status" className="mt-2 text-sm text-ink-2">{note}</p> : null}
      {result?.truncated ? <p role="note" className="mt-2 text-sm text-warn">{truncatedNote(result.truncated)}</p> : null}
      {!result ? (error ? null : <p className="mt-3 text-ink-2">Loading...</p>) : result.rows.length === 0 ? (
        <p className="mt-3 text-ink-2">{def.snapshot ? 'No stock to show.' : 'Nothing in this period.'}</p>
      ) : (
        <ReportTable result={result} />
      )}
    </section>
  );
}

/** Reports: the library, grouped, and one report at a time. */
export function Reports({ download = downloadBlob }: { download?: Download } = {}) {
  const outlets = useOutlets();
  const [openId, setOpenId] = useState<string | null>(null);
  const open = REPORTS.find((r) => r.id === openId);
  if (open) return <ReportPage key={open.id} def={open} download={download} onBack={() => setOpenId(null)} />;
  const card = 'flex min-h-[72px] flex-col items-start rounded-xl border border-line p-3 text-left hover:bg-surface';
  const allowed = REPORTS.filter((r) => !r.feature || has(r.feature));
  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">Reports</h1>
      {REPORT_GROUPS.filter((group) => allowed.some((r) => r.group === group)).map((group) => (
        <div key={group} className="mt-4">
          <h2 className="text-xs font-bold uppercase tracking-wide text-ink-3">{group}</h2>
          <div className="mt-2 grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
            {allowed.filter((r) => r.group === group && (!r.multiOutlet || outlets?.multi)).map((r) => (
              <button key={r.id} type="button" className={card} onClick={() => setOpenId(r.id)}>
                <span className="font-semibold">{r.title}</span>
                <span className="text-sm text-ink-2">{r.about}</span>
              </button>
            ))}
            {group === 'Stock' && has('recipes') ? (
              <a href="#/stock/ingredient-usage" className={card}>
                <span className="font-semibold">Ingredient usage</span>
                <span className="text-sm text-ink-2">What recipes used, what was received and thrown away.</span>
              </a>
            ) : null}
          </div>
        </div>
      ))}
    </section>
  );
}
