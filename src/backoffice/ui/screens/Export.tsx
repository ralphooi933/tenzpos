import { useState } from 'react';
import { mytDayStart, todayMyt } from '../../format';
import {
  buildWorkbook,
  exportFileName,
  LINES_COLUMNS,
  loadExportData,
  noteExcelExport,
  SALES_COLUMNS,
  toCsv,
  type ExportRange,
} from '../../services/exportData';
import { useBoDeps } from '../BoDepsContext';
import { useShop } from '../ShopContext';
import { downloadBlob, type Download } from '../download';
import { DateField } from '../../../shared/DateField';
import { Field, dateBoxClass } from '../components/Field';
import { Button, errorBoxClass } from '../../../ui';
import { OutletPicker } from '../components/OutletPicker';
import { useOutlets } from '../useOutlets';
import { messageOf } from '../errors';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const BAD_DATE = 'A date must be a real day like 2026-11-25';

/** Sales export for the accountant: Excel (five sheets) or CSV, for MYT days from the first to the last inclusive. */
export function Export({ download = downloadBlob }: { download?: Download } = {}) {
  const deps = useBoDeps();
  const { shopId } = useShop();
  const today = todayMyt(deps);
  const [from, setFrom] = useState(`${today.slice(0, 8)}01`);
  const [to, setTo] = useState(today);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const outlets = useOutlets();
  const [outletId, setOutletId] = useState<string | null>(null);
  const multi = outlets?.multi === true;

  const real = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) && mytDayStart(d) !== null;
  const dateError = !real(from) || !real(to) ? BAD_DATE : to < from ? 'The to date is before the from date' : null;

  async function run(kind: 'xlsx' | 'sales-csv' | 'lines-csv') {
    const range: ExportRange = { from, to };
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const data = await loadExportData(deps, range, { outletId: multi ? outletId : null });
      const name = exportFileName(range, kind);
      let blob: Blob;
      if (kind === 'xlsx') blob = new Blob([(await buildWorkbook(data)) as BlobPart], { type: XLSX_TYPE });
      else
        blob = new Blob([kind === 'sales-csv' ? toCsv(data.sales, data.salesColumns ?? SALES_COLUMNS) : toCsv(data.lines, LINES_COLUMNS)], {
          type: 'text/csv;charset=utf-8',
        });
      if ((await download(name, blob)) === false) return;
      // Only an export of every outlet counts as "exported before deleting history".
      if (kind === 'xlsx' && !(multi && outletId)) noteExcelExport(range, shopId);
      setDone(`Downloaded ${name}: ${data.sales.length} sales, ${data.refunds.length} refund lines.`);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="flex max-w-3xl flex-col gap-4">
      <h1 className="text-[26px] font-[750] tracking-tight">Export</h1>
      <p className="text-ink-2">
        Sales, lines, payments, refunds and a daily summary for any range of days (Malaysia time). A refund counts on the day it
        happened. Excel has all five sheets; the CSV buttons give the Sales sheet or the Lines sheet alone.
      </p>
      <div className="flex flex-wrap items-end gap-3 rounded-2xl border border-line bg-surface p-4">
        <Field label="From">
          <DateField className={dateBoxClass} value={from} onChange={setFrom} />
        </Field>
        <Field label="To">
          <DateField className={dateBoxClass} value={to} onChange={setTo} />
        </Field>
        <OutletPicker outlets={outlets} value={outletId} onChange={setOutletId} />
        <Button variant="primary" disabled={busy || dateError !== null} onClick={() => void run('xlsx')} className="text-sm">
          Excel
        </Button>
        <Button disabled={busy || dateError !== null} onClick={() => void run('sales-csv')} className="text-sm">
          Sales CSV
        </Button>
        <Button disabled={busy || dateError !== null} onClick={() => void run('lines-csv')} className="text-sm">
          Lines CSV
        </Button>
      </div>
      {dateError ? <p role="alert" className={`text-sm ${errorBoxClass}`}>{dateError}</p> : null}
      {busy ? <p className="text-ink-2">Preparing the file...</p> : null}
      {error ? <p role="alert" className={errorBoxClass}>{error}</p> : null}
      {done ? <p role="status" className="rounded-xl bg-success/10 px-3 py-2 text-success ring-1 ring-success/40">{done}</p> : null}
    </section>
  );
}
