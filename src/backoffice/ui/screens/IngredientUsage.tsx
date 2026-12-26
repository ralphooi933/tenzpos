import { useEffect, useState } from 'react';
import { formatRM } from '../../../domain/money';
import { formatIngredientQty } from '../../../domain/recipes';
import { DateField } from '../../../shared/DateField';
import { Button, errorBoxClass } from '../../../ui';
import { todayMyt } from '../../format';
import { buildUsageWorkbook, loadUsageReport, usageFileName, type UsageReport } from '../../services/ingredients';
import { useBoDeps } from '../BoDepsContext';
import { downloadBlob, type Download } from '../download';
import { dateBoxClass } from '../components/Field';
import { OutletPicker } from '../components/OutletPicker';
import { useOutlets } from '../useOutlets';
import { addDays } from '../../services/dashboardPeriod';
import { reasonOf } from '../errors';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** Reports > Ingredient usage: what each ingredient did between two days, at one outlet or all of them, with an Excel export. */
export function IngredientUsage({ download = downloadBlob }: { download?: Download } = {}) {
  const deps = useBoDeps();
  const outlets = useOutlets();
  const today = todayMyt(deps);
  const [from, setFrom] = useState(addDays(today, -6));
  const [to, setTo] = useState(today);
  const [outletId, setOutletId] = useState<string | null>(null);
  const [report, setReport] = useState<UsageReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setError(null);
    loadUsageReport(deps, from, to, outletId).then(
      (r) => live && setReport(r),
      (e: unknown) => live && (setReport(null), setError(reasonOf(e))),
    );
    return () => {
      live = false;
    };
  }, [deps, from, to, outletId]);

  async function exportExcel() {
    if (!report) return;
    setError(null);
    setNote(null);
    try {
      const label = outletId ? outlets?.nameOf(outletId) ?? '' : 'All outlets';
      const bytes = await buildUsageWorkbook(report, label);
      const name = usageFileName(report.from, report.to);
      if ((await download(name, new Blob([bytes as BlobPart], { type: XLSX_TYPE }))) === false) return;
      setNote(`Downloaded ${name}: ${report.rows.length} ingredients.`);
    } catch (e) {
      setError(reasonOf(e));
    }
  }

  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">Ingredient usage</h1>
      <p className="mt-1 max-w-2xl text-sm text-ink-2">
        What was used by sales and baking, returned by voids, received, thrown away and corrected. The cost is the net use at today&apos;s ingredient cost.
      </p>
      <div className="mt-3 flex flex-wrap items-end gap-3">
        <div className="flex flex-col gap-1">
          <span className="text-sm font-medium text-ink-2">From</span>
          <DateField aria-label="From date" value={from} onChange={setFrom} className={dateBoxClass} />
        </div>
        <div className="flex flex-col gap-1">
          <span className="text-sm font-medium text-ink-2">To</span>
          <DateField aria-label="To date" value={to} onChange={setTo} className={dateBoxClass} />
        </div>
        <OutletPicker outlets={outlets} value={outletId} onChange={setOutletId} />
        <Button onClick={() => void exportExcel()} disabled={!report || report.rows.length === 0}>Export to Excel</Button>
      </div>
      {error ? <p role="alert" className={`mt-2 ${errorBoxClass}`}>{error}</p> : null}
      {note ? <p role="status" className="mt-2 text-sm text-ink-2">{note}</p> : null}
      {!report ? (error ? null : <p className="mt-2 text-ink-2">Loading...</p>) : report.rows.length === 0 ? (
        <p className="mt-3 text-ink-2">No ingredient movements in this period.</p>
      ) : (
        <table className="mt-3 w-full text-left text-sm">
          <thead>
            <tr className="border-b border-line text-xs uppercase tracking-wide text-ink-3">
              <th className="py-2 font-medium">Ingredient</th><th className="text-right">Used</th><th className="text-right">Returned by voids</th>
              <th className="text-right">Net used</th><th className="text-right">Received</th><th className="text-right">Disposed</th>
              <th className="text-right">Adjusted</th><th className="text-right">Cost of net use</th>
            </tr>
          </thead>
          <tbody>
            {report.rows.map((r) => (
              <tr key={r.ingredientId} className="border-b border-line-soft">
                <td className="py-2 font-medium">{r.name}</td>
                <td className="text-right tabular-nums">{formatIngredientQty(r.used, r.unit)}</td>
                <td className="text-right tabular-nums">{formatIngredientQty(r.returned, r.unit)}</td>
                <td className="text-right tabular-nums">{formatIngredientQty(r.netUsed, r.unit)}</td>
                <td className="text-right tabular-nums">{formatIngredientQty(r.received, r.unit)}</td>
                <td className="text-right tabular-nums">{formatIngredientQty(r.disposed, r.unit)}</td>
                <td className="text-right tabular-nums">{formatIngredientQty(r.adjusted, r.unit)}</td>
                <td className="text-right tabular-nums">{formatRM(r.costSen)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr><td colSpan={7} className="py-2 text-right font-semibold">Total cost of net use</td><td className="text-right font-semibold tabular-nums">{formatRM(report.totalCostSen)}</td></tr>
          </tfoot>
        </table>
      )}
    </section>
  );
}
