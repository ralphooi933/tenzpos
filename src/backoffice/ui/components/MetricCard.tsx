import { formatRM } from '../../../domain/money';
import { changePct, type Bucket, type MetricDef } from '../../services/dashboardMetrics';
import { KebabMenu } from './KebabMenu';

export const showValue = (def: MetricDef, v: number): string => (def.kind === 'money' ? formatRM(Math.round(v)) : String(Math.round(v)));

function Sparkline({ values }: { values: number[] }) {
  const w = 96;
  const h = 28;
  const max = Math.max(0, ...values);
  const step = values.length > 1 ? w / (values.length - 1) : 0;
  const pts = values.map((v, i) => `${(i * step).toFixed(1)},${(h - 2 - (max === 0 ? 0 : (v / max) * (h - 4))).toFixed(1)}`);
  return (
    <svg viewBox={`0 0 ${w} ${h}`} width={w} height={h} aria-hidden="true" className="shrink-0">
      {values.length > 1 ? (
        <polyline points={pts.join(' ')} fill="none" strokeWidth={1.75} strokeLinejoin="round" strokeLinecap="round" stroke="var(--color-live)" />
      ) : (
        <circle cx={w / 2} cy={h / 2} r={2} fill="var(--color-live)" />
      )}
    </svg>
  );
}

/** The figure with the RM prefix smaller and quieter; the text content is unchanged. */
function Value({ text }: { text: string }) {
  const m = /^(-?)(RM )(.*)$/.exec(text);
  if (!m) return <>{text}</>;
  return (
    <>
      {m[1]}
      <span className="text-sm font-semibold text-ink-3">{m[2]}</span>
      {m[3]}
    </>
  );
}

export function Change({ def, cur, prev }: { def: MetricDef; cur: number; prev: number }) {
  const pct = changePct(cur, prev);
  if (pct === null) return <span className="text-xs text-ink-3">New, nothing before</span>;
  if (pct === 0) return <span className="text-xs text-ink-3">No change</span>;
  const up = pct > 0;
  const good = def.worseWhenUp ? !up : up;
  return (
    <span
      className={`text-xs font-medium tabular-nums ${good ? 'text-success' : 'text-danger'}`}
      aria-label={`${up ? 'Up' : 'Down'} ${Math.abs(pct)} percent on the previous period`}
    >
      {`${up ? '▲' : '▼'} ${Math.abs(pct)}%`}
    </span>
  );
}

export function MetricCardSkeleton() {
  return (
    <div aria-hidden="true" className="h-32 animate-pulse rounded-2xl border border-line bg-surface p-4">
      <div className="h-3 w-24 rounded bg-raised" />
      <div className="mt-4 h-7 w-32 rounded bg-raised" />
      <div className="mt-4 h-3 w-16 rounded bg-raised" />
    </div>
  );
}

/** One KPI: the big number, its change on the previous period, a sparkline and a menu. */
export function MetricCard({
  def, totals, previous, spark, onSummary, onExcel, onPdf,
}: {
  def: MetricDef;
  totals: Bucket;
  previous: Bucket | null;
  spark: number[];
  onSummary: () => void;
  onExcel: () => void;
  onPdf: () => void;
}) {
  const cur = def.value(totals);
  return (
    <article aria-label={def.label} className="flex flex-col justify-between rounded-2xl border border-line bg-surface p-4 transition hover:-translate-y-0.5 hover:border-[#2A4670]">
      <header className="flex items-start justify-between gap-2">
        <h3 className="text-xs font-medium text-ink-3">{def.label}</h3>
        <KebabMenu
          label={`${def.label} menu`}
          items={[
            { label: 'View summary', onSelect: onSummary },
            { label: 'Download Excel', onSelect: onExcel },
            { label: 'Download PDF', onSelect: onPdf },
          ]}
        />
      </header>
      <div className="mt-1 flex items-end justify-between gap-2">
        <div>
          <p className="text-[26px] font-bold tabular-nums text-ink" data-testid={`value-${def.key}`}>
            <Value text={showValue(def, cur)} />
          </p>
          {def.key === 'unpaid' ? <p className="text-xs text-ink-3">{`${formatRM(totals.unpaidSen)} to collect`}</p> : null}
        </div>
        <Sparkline values={spark} />
      </div>
      <p className="mt-2 min-h-4">{previous ? <Change def={def} cur={cur} prev={def.value(previous)} /> : null}</p>
    </article>
  );
}
