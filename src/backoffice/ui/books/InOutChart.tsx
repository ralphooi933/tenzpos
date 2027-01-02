import { useId, useState, type KeyboardEvent } from 'react';
import type { MonthFigures } from '../../services/booksHome';
import { axisRM, niceScale } from '../components/SeriesChart';
import { money } from './common';

// Checked for colour blindness and for contrast on white (the data-viz rules this app's charts follow).
const IN = '#1f6fd6';
const OUT = '#d97706';
const SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const monthName = (from: string): string => `${SHORT[Number(from.slice(5, 7)) - 1]} ${from.slice(0, 4)}`;

const W = 640;
const H = 250;
const L = 72;
const T = 12;
const B = 30;
const PH = H - T - B;
/** The drawing shrinks to about half on a phone, so its words start larger there. */
const TICK = 'text-[22px] sm:text-[13px]';

/** Earned and spent, month by month, side by side on one scale. */
export function InOutChart({ months }: { months: MonthFigures[] }) {
  const id = useId();
  const [at, setAt] = useState<number | null>(null);
  const scale = niceScale(Math.max(0, ...months.flatMap((m) => [m.inSen, m.outSen])));
  const slot = (W - L) / Math.max(1, months.length);
  const bar = Math.min(28, slot * 0.28);
  const y = (sen: number): number => T + PH - (Math.max(0, sen) / scale.top) * PH;
  const middle = (i: number): number => L + slot * i + slot / 2;
  const hit = at === null ? null : months[at];

  function key(e: KeyboardEvent) {
    if (e.key === 'ArrowRight') setAt((i) => Math.min(months.length - 1, (i ?? -1) + 1));
    else if (e.key === 'ArrowLeft') setAt((i) => Math.max(0, (i ?? months.length) - 1));
    else if (e.key === 'Escape') setAt(null);
    else return;
    e.preventDefault();
  }

  return (
    <figure className="m-0">
      <figcaption className="mb-2 flex flex-wrap gap-x-5 text-sm text-ink-2">
        <span className="inline-flex items-center gap-2"><span aria-hidden="true" className="h-3 w-3" style={{ background: IN }} />Earned</span>
        <span className="inline-flex items-center gap-2"><span aria-hidden="true" className="h-3 w-3" style={{ background: OUT }} />Spent</span>
      </figcaption>
      <div className="relative" tabIndex={0} role="group" aria-label="Earned and spent each month. Use the arrow keys to read each month." onKeyDown={key} onBlur={() => setAt(null)}>
        <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full select-none" aria-hidden="true" onPointerLeave={() => setAt(null)}>
          {scale.ticks.map((t) => (
            <g key={t}>
              <line x1={L} x2={W} y1={y(t)} y2={y(t)} stroke={t === 0 ? 'var(--color-line)' : 'var(--color-line-soft)'} />
              <text x={L - 8} y={y(t) + 4} textAnchor="end" className={TICK} fill="var(--color-ink-3)">{axisRM(t)}</text>
            </g>
          ))}
          {months.map((m, i) => (
            <g key={m.from} onPointerEnter={() => setAt(i)} onPointerDown={() => setAt(i)}>
              <rect x={L + slot * i} y={T} width={slot} height={PH + B} fill={at === i ? 'var(--color-sunk)' : 'transparent'} />
              <rect x={middle(i) - bar - 1} y={y(m.inSen)} width={bar} height={T + PH - y(m.inSen)} fill={IN} />
              <rect x={middle(i) + 1} y={y(m.outSen)} width={bar} height={T + PH - y(m.outSen)} fill={OUT} />
              <text x={middle(i)} y={H - 10} textAnchor="middle" className={TICK} fill="var(--color-ink-3)">{SHORT[Number(m.from.slice(5, 7)) - 1]}</text>
            </g>
          ))}
        </svg>
        {hit && at !== null ? (
          <div
            role="status"
            className="pointer-events-none absolute top-0 whitespace-nowrap z-10 border border-line bg-surface px-3 py-2 text-sm shadow-md"
            style={{ left: `${(middle(at) / W) * 100}%`, transform: `translateX(${at >= months.length / 2 ? 'calc(-100% - 2.5rem)' : '2.5rem'})` }}
          >
            <p className="font-semibold">{monthName(hit.from)}</p>
            <p className="tabular-nums">Earned {money(hit.inSen)}</p>
            <p className="tabular-nums">Spent {money(hit.outSen)}</p>
            <p className="font-semibold tabular-nums">{hit.profitSen < 0 ? 'Loss' : 'Profit'} {money(Math.abs(hit.profitSen))}</p>
          </div>
        ) : null}
      </div>
      <table className="sr-only" aria-labelledby={id}>
        <caption id={id}>Earned and spent each month</caption>
        <thead><tr><th scope="col">Month</th><th scope="col">Earned</th><th scope="col">Spent</th><th scope="col">Profit</th></tr></thead>
        <tbody>
          {months.map((m) => (
            <tr key={m.from}><th scope="row">{monthName(m.from)}</th><td>{money(m.inSen)}</td><td>{money(m.outSen)}</td><td>{money(m.profitSen)}</td></tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}
