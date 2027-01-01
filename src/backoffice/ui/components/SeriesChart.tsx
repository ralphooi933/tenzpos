import { useId, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { formatRM } from '../../../domain/money';

export interface ChartPoint {
  /** Axis text, short (`9AM`, `03/12`). */
  label: string;
  /** Tooltip and table text (`03/12/2026`, `09:00–09:59`). */
  full: string;
  /** Sen (or a count when the chart's `unit` is `count`). */
  value: number;
  /** Sen in the comparison period at the same position; undefined when the comparison is off. */
  prev?: number;
}

const W = 720;
const H = 300;
const L = 64;
const R = 16;
const T = 12;
const B = 34;
const PW = W - L - R;
const PH = H - T - B;

const money = (sen: number): string => formatRM(Number.isFinite(sen) ? Math.round(sen) : 0);

/** A tidy top and step (sen) for a y axis that starts at 0: about four intervals of 1, 2, 2.5, 5 or 10 times a power of ten. */
export function niceScale(maxSen: number, whole = false): { top: number; step: number; ticks: number[] } {
  const max = Number.isFinite(maxSen) && maxSen > 0 ? maxSen : 0;
  if (max === 0) return whole ? { top: 4, step: 1, ticks: [0, 1, 2, 3, 4] } : { top: 400, step: 100, ticks: [0, 100, 200, 300, 400] };
  const raw = max / 4;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const nice = [1, 2, 2.5, 5, 10].map((f) => f * pow).find((s) => s >= raw) ?? 10 * pow;
  const step = whole ? Math.max(1, Math.ceil(nice)) : Math.max(10, nice);
  const top = Math.ceil(max / step) * step;
  return { top, step, ticks: Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step) };
}

/** An axis amount in RM without the prefix: `0`, `50`, `1,500`, or `2.50` when it is not whole ringgit. */
export function axisRM(sen: number): string {
  const s = sen % 100 === 0 ? String(sen / 100) : (sen / 100).toFixed(2);
  return s.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * Sales over time as an inline SVG chart: bars or a line for the current period, the previous period
 * as a faint dashed line, a labelled x axis, an RM y axis with gridlines, a hover (or arrow-key)
 * tooltip with exact values, a legend, and a visually hidden table of the same numbers.
 */
export function SeriesChart({
  points, kind, title, currentName, previousName, unit = 'rm',
}: {
  points: ChartPoint[];
  kind: 'line' | 'bars';
  title: string;
  currentName: string;
  previousName?: string;
  /** `rm`: values are sen, shown as ringgit. `count`: values are whole numbers (quantity, bills). */
  unit?: 'rm' | 'count';
}) {
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const n = points.length;
  const hasPrev = points.some((p) => p.prev !== undefined);
  const vals = points.flatMap((p) => [p.value, p.prev ?? 0]).map((v) => (Number.isFinite(v) ? Math.max(0, v) : 0));
  const count = unit === 'count';
  const fmt = (v: number): string => (count ? String(Math.round(Number.isFinite(v) ? v : 0)) : money(v));
  const scale = niceScale(Math.max(0, ...vals), count);
  const slot = n === 0 ? PW : PW / n;
  const cx = (i: number): number => L + slot * i + slot / 2;
  const y = (v: number): number => T + PH - (Math.max(0, Number.isFinite(v) ? v : 0) / scale.top) * PH;
  const every = Math.max(1, Math.ceil(n / 8));
  const total = points.reduce((a, p) => a + (Number.isFinite(p.value) ? p.value : 0), 0);
  const peak = points.reduce<ChartPoint | null>((a, p) => (a === null || p.value > a.value ? p : a), null);
  const summary = `${title}. Total ${fmt(total)}${peak && peak.value > 0 ? `, highest ${fmt(peak.value)} at ${peak.full}` : ''}.`;

  const line = (get: (p: ChartPoint) => number | undefined): string =>
    points.flatMap((p, i) => (get(p) === undefined ? [] : [`${i === 0 ? 'M' : 'L'}${cx(i).toFixed(1)} ${y(get(p)!).toFixed(1)}`])).join(' ');

  function move(e: PointerEvent<SVGSVGElement>) {
    const r = e.currentTarget.getBoundingClientRect();
    if (r.width === 0 || n === 0) return;
    const x = ((e.clientX - r.left) / r.width) * W;
    setHover(Math.min(n - 1, Math.max(0, Math.floor((x - L) / slot))));
  }
  function key(e: KeyboardEvent) {
    if (n === 0) return;
    if (e.key === 'ArrowRight') setHover((h) => Math.min(n - 1, (h ?? -1) + 1));
    else if (e.key === 'ArrowLeft') setHover((h) => Math.max(0, (h ?? n) - 1));
    else if (e.key === 'Escape') setHover(null);
    else return;
    e.preventDefault();
  }

  const hp = hover === null ? null : points[hover];
  return (
    <figure className="m-0">
      <div
        ref={box}
        className="relative"
        tabIndex={0}
        role="group"
        aria-label={`${summary} Use the arrow keys to read each point.`}
        onKeyDown={key}
        onBlur={() => setHover(null)}
      >
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="h-auto w-full touch-none select-none"
          aria-hidden="true"
          onPointerMove={move}
          onPointerLeave={() => setHover(null)}
        >
          {scale.ticks.map((t) => (
            <g key={t}>
              <line x1={L} x2={W - R} y1={y(t)} y2={y(t)} stroke={t === 0 ? 'var(--color-line)' : 'var(--color-line-soft)'} strokeWidth={1} />
              <text x={L - 8} y={y(t) + 4} textAnchor="end" fill="var(--color-ink-3)" fontSize={12}>
                {count ? t : axisRM(t)}
              </text>
            </g>
          ))}
          <text x={14} y={T + PH / 2} transform={`rotate(-90 14 ${T + PH / 2})`} textAnchor="middle" fill="var(--color-ink-3)" fontSize={12}>
            {count ? '' : 'RM'}
          </text>
          {points.map((p, i) =>
            i % every === 0 ? (
              <text key={p.full} x={cx(i)} y={H - 12} textAnchor="middle" fill="var(--color-ink-3)" fontSize={12}>
                {p.label}
              </text>
            ) : null,
          )}
          {kind === 'bars'
            ? points.map((p, i) => {
                const h = PH - (y(p.value) - T);
                const bw = Math.max(2, Math.min(36, slot * 0.62));
                return (
                  <rect
                    key={p.full}
                    x={cx(i) - bw / 2}
                    y={y(p.value)}
                    width={bw}
                    height={Math.max(0, h)}
                    rx={2}
                    fill="var(--color-live)"
                    fillOpacity={hover === i ? 1 : 0.85}
                  />
                );
              })
            : (
              <>
                {n > 1 ? (
                  <path
                    d={`${line((p) => p.value)} L${cx(n - 1).toFixed(1)} ${y(0).toFixed(1)} L${cx(0).toFixed(1)} ${y(0).toFixed(1)} Z`}
                    fill="var(--color-live)"
                    fillOpacity={0.1}
                    stroke="none"
                  />
                ) : null}
                <path d={line((p) => p.value)} fill="none" stroke="var(--color-live)" strokeWidth={2.5} strokeLinejoin="round" strokeLinecap="round" />
                {n <= 31
                  ? points.map((p, i) => <circle key={p.full} cx={cx(i)} cy={y(p.value)} r={hover === i ? 5 : 3} fill="var(--color-live)" stroke="var(--color-surface)" strokeWidth={1.5} />)
                  : null}
              </>
            )}
          {hasPrev ? (
            <path d={line((p) => p.prev)} fill="none" stroke="#7C8AA0" strokeWidth={2} strokeDasharray="6 5" strokeLinecap="round" />
          ) : null}
          {hover !== null ? <line x1={cx(hover)} x2={cx(hover)} y1={T} y2={T + PH} stroke="var(--color-line)" strokeWidth={1} /> : null}
        </svg>
        {hp ? (
          <div
            role="status"
            data-testid="chart-tooltip"
            className="pointer-events-none absolute top-2 z-10 min-w-40 rounded-lg border border-line bg-raised px-3 py-2 text-xs text-ink"
            style={{ left: `${(cx(hover!) / W) * 100}%`, transform: `translateX(${hover! > n / 2 ? '-105%' : '5%'})` }}
          >
            <p className="font-medium">{hp.full}</p>
            <p className="tabular-nums">{`${currentName}: ${fmt(hp.value)}`}</p>
            {hp.prev !== undefined ? <p className="tabular-nums text-ink-2">{`${previousName ?? 'Previous'}: ${fmt(hp.prev)}`}</p> : null}
          </div>
        ) : null}
      </div>
      <figcaption className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-xs text-ink-3">
        <span className="inline-flex items-center gap-1.5">
          <svg width="18" height="8" aria-hidden="true">
            {kind === 'bars' ? <rect width="18" height="8" rx="2" fill="var(--color-live)" /> : <line x1="0" x2="18" y1="4" y2="4" stroke="var(--color-live)" strokeWidth="2.5" />}
          </svg>
          {currentName}
        </span>
        {hasPrev ? (
          <span className="inline-flex items-center gap-1.5">
            <svg width="18" height="8" aria-hidden="true">
              <line x1="0" x2="18" y1="4" y2="4" stroke="#7C8AA0" strokeWidth="2" strokeDasharray="4 3" />
            </svg>
            {previousName ?? 'Previous period'}
          </span>
        ) : null}
      </figcaption>
      <table className="sr-only" aria-labelledby={`${id}-cap`}>
        <caption id={`${id}-cap`}>{title}</caption>
        <thead>
          <tr>
            <th scope="col">When</th>
            <th scope="col">{currentName}</th>
            {hasPrev ? <th scope="col">{previousName ?? 'Previous period'}</th> : null}
          </tr>
        </thead>
        <tbody>
          {points.map((p) => (
            <tr key={p.full}>
              <th scope="row">{p.full}</th>
              <td>{fmt(p.value)}</td>
              {hasPrev ? <td>{fmt(p.prev ?? 0)}</td> : null}
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}
