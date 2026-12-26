import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  buildTrendPdf, buildTrendWorkbook, metricFileName, type Cell, type ExportContext, type SummaryTable,
} from '../../services/dashboardExport';
import type { DashboardMetrics } from '../../services/dashboardMetrics';
import { rangeDays, type DateRange, type TimeWindow } from '../../services/dashboardPeriod';
import {
  grainOf, loadSeries, seriesSlots, type SeriesMeasure, type SeriesSlot, type TrendView,
} from '../../services/dashboardSeries';
import { loadCatalog } from '../../services/catalog';
import { errorBoxClass, inputClass } from '../../../ui';
import { useBoDeps } from '../BoDepsContext';
import type { Download } from '../download';
import { KebabMenu } from './KebabMenu';
import { Panel } from './Panel';
import { SearchSelect } from './SearchSelect';
import { SeriesChart, type ChartPoint } from './SeriesChart';
import { messageOf } from '../errors';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const VIEWS: Array<{ id: TrendView; label: string }> = [
  { id: 'day', label: 'By day' },
  { id: 'hour', label: 'By hour' },
  { id: 'dow', label: 'By day of week' },
  { id: 'item', label: 'By item…' },
  { id: 'category', label: 'By category…' },
];
const GRAIN_TEXT = { day: 'day', hour: 'hour', dow: 'day of week' } as const;

/**
 * The Sales trend card: one chart with a "Show" menu (by day, hour, day of week, item or category),
 * all for the page's period, comparison and time window, with a menu to download what is on screen.
 */
export function SalesTrend({
  range, compare, window, cur, ctx, download, outletId = null,
}: {
  /** One outlet's sales only; null is every outlet. */
  outletId?: string | null;
  range: DateRange;
  compare: DateRange | null;
  window: TimeWindow;
  cur: DashboardMetrics;
  ctx: ExportContext;
  download: Download;
}) {
  const deps = useBoDeps();
  const uid = useId();
  const one = rangeDays(range) === 1;
  const [picked, setView] = useState<TrendView | null>(null);
  const view: TrendView = picked ?? (one ? 'hour' : 'day');
  const [itemId, setItemId] = useState<string | null>(null);
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const [wanted, setMeasure] = useState<SeriesMeasure>('sen');
  const [exportError, setExportError] = useState<string | null>(null);

  // Every active item and category can be charted, not only the ones in the page's top list. Loaded once.
  const [catalog, setCatalog] = useState<Awaited<ReturnType<typeof loadCatalog>> | null>(null);
  useEffect(() => {
    let alive = true;
    loadCatalog(deps).then((c) => { if (alive) setCatalog(c); }).catch(() => undefined);
    return () => { alive = false; };
  }, [deps]);
  const itemOptions = useMemo(() => {
    const seen = new Map<string, string>();
    if (catalog) {
      const itemName = new Map(catalog.items.map((i) => [i.id, i.name]));
      for (const v of catalog.variants) {
        if (!v.active) continue;
        const base = itemName.get(v.itemId);
        seen.set(v.id, base && base !== v.name ? `${base} ${v.name}` : v.name);
      }
    }
    // Keep anything the period's sales already name, so the choice never loses an entry.
    for (const i of cur.byItem) if (!seen.has(i.variantId)) seen.set(i.variantId, i.name);
    return [...seen].map(([id, label]) => ({ id, label }));
  }, [catalog, cur.byItem]);
  const categoryOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const c of catalog?.categories ?? []) if (c.active) seen.set(c.id, c.name);
    for (const c of cur.byCategory) if (!seen.has(c.id)) seen.set(c.id, c.name);
    return [...seen].map(([id, label]) => ({ id, label }));
  }, [catalog, cur.byCategory]);
  const subject = view === 'item' || view === 'category';
  const options = view === 'item' ? itemOptions : categoryOptions;
  const chosenId = view === 'item' ? itemId ?? options[0]?.id ?? null : view === 'category' ? categoryId ?? options[0]?.id ?? null : null;
  const chosenName = options.find((o) => o.id === chosenId)?.label ?? null;
  const measures: Array<{ id: SeriesMeasure; label: string }> = [
    { id: 'sen', label: 'Revenue (RM)' },
    subject ? { id: 'qty', label: 'Quantity' } : { id: 'bills', label: 'Bills' },
  ];
  const measure = measures.some((m) => m.id === wanted) ? wanted : 'sen';
  const grain = grainOf(view, range);
  const needsChoice = subject && chosenId === null;

  const [state, setState] = useState<{ cur: SeriesSlot[]; prev: SeriesSlot[] | null; error: string | null; key: string } | null>(null);
  const seq = useRef(0);
  const key = JSON.stringify([range, compare, window, grain, view === 'item' ? chosenId : null, view === 'category' ? chosenId : null, outletId]);

  useEffect(() => {
    if (needsChoice) return;
    const mine = ++seq.current;
    const q = { group: grain, itemId: view === 'item' ? chosenId : null, categoryId: view === 'category' ? chosenId : null, outletId };
    Promise.all([
      loadSeries(deps, range, window, q),
      compare ? loadSeries(deps, compare, window, q) : Promise.resolve(null),
    ])
      .then(([c, p]) => {
        if (mine !== seq.current) return;
        setState({ cur: seriesSlots(grain, range, c), prev: p && compare ? seriesSlots(grain, compare, p) : null, error: null, key });
      })
      .catch((e) => {
        if (mine === seq.current) setState({ cur: [], prev: null, error: messageOf(e), key });
      });
    // `key` stands for every input that matters here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deps, key, needsChoice]);

  const ready = state !== null && state.key === key ? state : null;
  const pick = (s: SeriesSlot): number => (measure === 'sen' ? s.sen : measure === 'qty' ? s.qty : s.bills);
  const points: ChartPoint[] = ready
    ? ready.cur.map((s, i) => {
        const p: ChartPoint = { label: s.label, full: s.full, value: pick(s) };
        const pv = ready.prev?.[i];
        return ready.prev ? { ...p, prev: pv ? pick(pv) : 0 } : p;
      })
    : [];
  const quiet = ready !== null && points.every((p) => p.value === 0 && (p.prev ?? 0) === 0);
  const what = subject ? chosenName ?? '' : 'Bill nett';
  const chartTitle = subject
    ? `${what} ${measure === 'qty' ? 'quantity' : 'sales (RM)'} by ${GRAIN_TEXT[grain]}`
    : measure === 'bills' ? `Bills by ${GRAIN_TEXT[grain]}` : `${what} by ${GRAIN_TEXT[grain]}`;
  const count = measure !== 'sen';

  function tables(): SummaryTable[] {
    if (!ready) return [];
    const hasPrev = ready.prev !== null;
    const rows: Cell[][] = ready.cur.map((s, i) => {
      const p = ready.prev?.[i];
      const row: Cell[] = [s.full, s.sen, s.qty, s.bills];
      if (hasPrev) row.push(p?.sen ?? 0, p?.qty ?? 0, p?.bills ?? 0);
      return row;
    });
    const sum = (f: (s: SeriesSlot) => number, list: SeriesSlot[]) => list.reduce((a, s) => a + f(s), 0);
    const total: Cell[] = ['Total', sum((s) => s.sen, ready.cur), sum((s) => s.qty, ready.cur), sum((s) => s.bills, ready.cur)];
    if (ready.prev) total.push(sum((s) => s.sen, ready.prev), sum((s) => s.qty, ready.prev), sum((s) => s.bills, ready.prev));
    return [{
      title: chartTitle,
      columns: [
        { header: grain === 'day' ? 'Date' : grain === 'hour' ? 'Hour' : 'Day', kind: 'text' },
        { header: 'Sales', kind: 'money' }, { header: 'Quantity', kind: 'int' }, { header: 'Bills', kind: 'int' },
        ...(hasPrev ? [{ header: 'Previous sales', kind: 'money' as const }, { header: 'Previous quantity', kind: 'int' as const }, { header: 'Previous bills', kind: 'int' as const }] : []),
      ],
      rows: [...rows, total],
    }];
  }

  async function exportView(kind: 'xlsx' | 'pdf') {
    setExportError(null);
    try {
      const name = metricFileName(`sales-trend-${view}${subject && chosenId ? `-${chosenId}` : ''}`, ctx.range, kind);
      const label = `Sales trend: ${chartTitle}`;
      if (kind === 'xlsx') download(name, new Blob([(await buildTrendWorkbook(label, tables(), ctx)) as BlobPart], { type: XLSX_TYPE }));
      else download(name, new Blob([(await buildTrendPdf(label, tables(), ctx)) as BlobPart], { type: 'application/pdf' }));
    } catch (e) {
      setExportError(`The file could not be made: ${messageOf(e)}`);
    }
  }

  const exportBlock = ready === null ? 'Wait for the chart to load.' : ready.error ? 'The chart did not load.' : quiet || points.length === 0 ? 'There is nothing to download.' : undefined;
  const basis = subject ? 'Item sales (after discounts, before SST)' : 'Bill nett (incl. SST, after discounts, voids excluded)';

  const menu = (
    <KebabMenu
      label="Sales trend menu"
      items={[
        { label: 'Download Excel', onSelect: () => void exportView('xlsx'), disabledReason: exportBlock },
        { label: 'Download PDF', onSelect: () => void exportView('pdf'), disabledReason: exportBlock },
      ]}
    />
  );

  return (
    <Panel title="Sales trend" className="lg:col-span-2" action={menu}>
      <div className="mb-3 flex flex-wrap items-center gap-3 text-sm">
        <label htmlFor={`${uid}-show`} className="flex items-center gap-2">
          <span className="text-ink-2">Show</span>
          <select
            id={`${uid}-show`}
            value={view}
            onChange={(e) => setView(e.target.value as TrendView)}
            className={inputClass}
          >
            {VIEWS.map((v) => (
              <option key={v.id} value={v.id}>{v.label}</option>
            ))}
          </select>
        </label>
        {view === 'item' ? <SearchSelect label="Item" options={itemOptions} value={chosenId} onChange={setItemId} /> : null}
        {view === 'category' ? <SearchSelect label="Category" options={categoryOptions} value={chosenId} onChange={setCategoryId} /> : null}
        <div role="group" aria-label="Measure" className="flex gap-1 rounded-xl bg-sunk p-1">
          {measures.map((m) => (
            <button
              key={m.id}
              type="button"
              aria-pressed={measure === m.id}
              onClick={() => setMeasure(m.id)}
              className={`min-h-10 rounded-lg px-3 text-sm active:translate-y-px ${measure === m.id ? 'bg-ink font-semibold text-canvas' : 'text-ink-2 hover:bg-surface'}`}
            >
              {m.label}
            </button>
          ))}
        </div>
      </div>
      <p className="mb-2 text-xs text-ink-3">{basis}</p>
      {exportError ? <p role="alert" className={`mb-2 text-sm ${errorBoxClass}`}>{exportError}</p> : null}
      {needsChoice ? (
        <p className="text-sm text-ink-3">{`There are no ${view === 'item' ? 'items' : 'categories'} with sales in this period.`}</p>
      ) : ready?.error ? (
        <p role="alert" className={`text-sm ${errorBoxClass}`}>{`The chart could not load: ${ready.error}`}</p>
      ) : ready === null ? (
        <p className="text-sm text-ink-3" role="status">Loading...</p>
      ) : quiet ? (
        <p className="text-sm text-ink-3">{subject ? 'No sales of this in this period.' : 'No sales in this period.'}</p>
      ) : (
        <SeriesChart
          points={points}
          kind={grain === 'day' && rangeDays(range) > 1 ? 'line' : 'bars'}
          title={chartTitle}
          currentName="This period"
          previousName="Previous period"
          unit={count ? 'count' : 'rm'}
        />
      )}
    </Panel>
  );
}
