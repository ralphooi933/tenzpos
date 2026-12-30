import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { todayMyt } from '../../format';
import { loadDashboard, resolveFlag, type DashboardData } from '../../services/dashboard';
import {
  buildMetricPdf, buildMetricWorkbook, metricFileName, type ExportContext,
} from '../../services/dashboardExport';
import {
  metricDef, metricsFor, METRICS, loadMetrics, slices, type DashboardMetrics, type MetricKey,
} from '../../services/dashboardMetrics';
import {
  FULL_DAY, previousPeriod, rangeProblem, resolvePreset, windowProblem,
  type DateRange, type PresetId, type TimeWindow,
} from '../../services/dashboardPeriod';
import { Button, errorBoxClass } from '../../../ui';
import { loadShopHeader } from '../../services/settings';
import { useBoDeps } from '../BoDepsContext';
import { useShop } from '../ShopContext';
import { downloadBlob, type Download } from '../download';
import { DashboardToolbar } from '../components/DashboardToolbar';
import { FlagsPanel, LowStockPanel, MembersCard, MethodsPanel, PickupsPanel, ProfitPanel, ShiftPanel, TabletsPanel, TopItemsPanel } from '../components/DashboardPanels';
import { MetricCard, MetricCardSkeleton } from '../components/MetricCard';
import { SalesTrend } from '../components/SalesTrend';
import { OutletPicker } from '../components/OutletPicker';
import { useOutlets } from '../useOutlets';
import { SummaryPanel } from '../components/SummaryPanel';
import { SoloHome } from '../components/SoloHome';
import { has } from '../../../shared/mode';
import { messageOf } from '../errors';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export function Dashboard({ download = downloadBlob }: { download?: Download } = {}) {
  const deps = useBoDeps();
  const today = todayMyt(deps);
  const [preset, setPreset] = useState<PresetId>('today');
  const [customRange, setCustomRange] = useState<DateRange>({ from: today, to: today });
  const [compareOn, setCompareOn] = useState(true);
  const [window, setWindow] = useState<TimeWindow>(FULL_DAY);
  const shop = useShop();
  const [shopName, setShopName] = useState(shop.shopName ?? 'TenzPOS');
  const outlets = useOutlets();
  const [pickedOutlet, setPickedOutlet] = useState<string | null>(null);
  const multi = outlets?.multi === true;
  // A single-outlet shop never filters: its calls are exactly the ones it always made.
  const outletId = multi ? pickedOutlet : null;

  const range = useMemo(() => resolvePreset(preset, today, customRange), [preset, today, customRange]);
  const compare = useMemo(() => (compareOn ? previousPeriod(range) : null), [compareOn, range]);
  const valid = rangeProblem(range) === null && windowProblem(window) === null;

  const [data, setData] = useState<DashboardData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [flagError, setFlagError] = useState<string | null>(null);
  const [busyFlag, setBusyFlag] = useState<number | null>(null);
  const [metrics, setMetrics] = useState<{ cur: DashboardMetrics; prev: DashboardMetrics | null; range: DateRange; compare: DateRange | null; window: TimeWindow; outletId: string | null } | null>(null);
  const [metricsError, setMetricsError] = useState<string | null>(null);
  const [loadingMetrics, setLoadingMetrics] = useState(true);
  const [summary, setSummary] = useState<MetricKey | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const seq = useRef(0);

  const load = useCallback(async () => {
    try {
      setData(await loadDashboard(deps, { outletId, multi }));
      setError(null);
    } catch (e) {
      setError(messageOf(e));
    }
  }, [deps, outletId, multi]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    let live = true;
    loadShopHeader(deps)
      .then((h) => live && String(h.business_name ?? '').trim() !== "" && setShopName(String(h.business_name).trim()))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [deps]);

  const loadMetricsNow = useCallback(async () => {
    if (!valid) return;
    const mine = ++seq.current;
    setLoadingMetrics(true);
    try {
      const [cur, prev] = await Promise.all([
        loadMetrics(deps, range, window, outletId),
        compare ? loadMetrics(deps, compare, window, outletId) : Promise.resolve(null),
      ]);
      if (mine !== seq.current) return;
      setMetrics({ cur, prev, range, compare, window, outletId });
      setMetricsError(null);
    } catch (e) {
      if (mine !== seq.current) return;
      setMetricsError(messageOf(e));
    } finally {
      if (mine === seq.current) setLoadingMetrics(false);
    }
  }, [deps, range, compare, window, valid, outletId]);

  useEffect(() => {
    void loadMetricsNow();
  }, [loadMetricsNow]);

  async function resolve(id: number) {
    setFlagError(null);
    setBusyFlag(id);
    try {
      await resolveFlag(deps, id);
      await load();
    } catch (e) {
      setFlagError(messageOf(e));
    } finally {
      setBusyFlag(null);
    }
  }

  function pick(p: PresetId, custom?: DateRange) {
    if (p === 'custom' && custom) setCustomRange(custom);
    setPreset(p);
  }

  const ctx: ExportContext | null = metrics
    ? { shopName, range: metrics.range, compare: metrics.compare, window: metrics.window, current: metrics.cur, previous: metrics.prev, generatedAt: deps.now() }
    : null;

  async function exportMetrics(keys: MetricKey[], kind: 'xlsx' | 'pdf', slug: string) {
    if (!ctx) return;
    setExportError(null);
    try {
      const name = metricFileName(slug, ctx.range, kind);
      if (kind === 'xlsx') download(name, new Blob([(await buildMetricWorkbook(keys, ctx)) as BlobPart], { type: XLSX_TYPE }));
      else download(name, new Blob([(await buildMetricPdf(keys, ctx)) as BlobPart], { type: 'application/pdf' }));
    } catch (e) {
      setExportError(`The file could not be made: ${messageOf(e)}`);
    }
  }

  const shown = metricsFor(metrics?.cur.totals, metrics?.prev?.totals);
  const now = deps.now();
  const slicesNow = metrics ? slices(metrics.range, metrics.cur) : null;

  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">Dashboard</h1>
      <SoloHome />
      <OutletPicker outlets={outlets} value={pickedOutlet} onChange={setPickedOutlet} className="mt-2" />
      <div className="mt-3">
        <DashboardToolbar
          shopName={shopName}
          preset={preset}
          range={range}
          onPick={pick}
          compare={compare}
          onCompare={setCompareOn}
          window={window}
          onWindow={setWindow}
          onDownloadAll={(kind) => void exportMetrics(shown.map((m) => m.key), kind, 'dashboard')}
        />
      </div>
      {!valid ? (
        <p role="alert" className={`mt-2 text-sm ${errorBoxClass}`}>
          {rangeProblem(range) ?? windowProblem(window)}
        </p>
      ) : null}
      {metricsError ? (
        <div className="mt-3">
          <p role="alert" className={`text-sm ${errorBoxClass}`}>{`The figures could not load: ${metricsError}`}</p>
          <Button className="mt-2" onClick={() => void loadMetricsNow()}>
            Try again
          </Button>
        </div>
      ) : null}
      {error === null ? null : <p role="alert" className={`mt-2 text-sm ${errorBoxClass}`}>{`Could not refresh: ${error}`}</p>}
      {exportError ? <p role="alert" className={`mt-2 text-sm ${errorBoxClass}`}>{exportError}</p> : null}

      <div
        className={`mt-4 grid grid-cols-2 gap-3 lg:grid-cols-3 ${loadingMetrics && metrics ? 'opacity-60' : ''}`}
        aria-busy={loadingMetrics}
        role="region"
        aria-label="Key figures"
      >
        {metrics && slicesNow
          ? shown.map((def) => (
              <MetricCard
                key={def.key}
                def={def}
                totals={metrics.cur.totals}
                previous={metrics.prev ? metrics.prev.totals : null}
                spark={slicesNow.slices.map((s) => def.value(s.bucket))}
                onSummary={() => setSummary(def.key)}
                onExcel={() => void exportMetrics([def.key], 'xlsx', def.slug)}
                onPdf={() => void exportMetrics([def.key], 'pdf', def.slug)}
              />
            ))
          : METRICS.map((m) => <MetricCardSkeleton key={m.key} />)}
      </div>

      {metrics && data ? (
        <div className="mt-4 grid gap-4 lg:grid-cols-2">
          {ctx ? <SalesTrend range={metrics.range} compare={metrics.compare} window={metrics.window} cur={metrics.cur} ctx={ctx} download={download} outletId={metrics.outletId} /> : null}
          <TopItemsPanel cur={metrics.cur} />
          <MethodsPanel cur={metrics.cur} />
          <PickupsPanel data={data} today={today} />

          <ProfitPanel profit={data.profit} today={today} />
          <LowStockPanel data={data} multi={multi} />
          <ShiftPanel data={data} />
          <FlagsPanel flags={data.flags} busyFlag={busyFlag} error={flagError} onResolve={(id) => void resolve(id)} />

          {shop.role === 'manager' || !has('members') ? null : <MembersCard />}

          {has('devices') && data.devices && <TabletsPanel devices={data.devices} now={now} />}
        </div>
      ) : metricsError === null && error === null ? (
        <p className="mt-4 text-sm text-ink-3" role="status">
          Loading...
        </p>
      ) : null}

      {summary && ctx ? (
        <SummaryPanel
          metric={summary}
          ctx={ctx}
          onClose={() => setSummary(null)}
          onExcel={() => void exportMetrics([summary], 'xlsx', metricDef(summary).slug)}
          onPdf={() => void exportMetrics([summary], 'pdf', metricDef(summary).slug)}
        />
      ) : null}
    </section>
  );
}
