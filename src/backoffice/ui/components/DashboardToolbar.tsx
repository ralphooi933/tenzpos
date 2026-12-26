import { useEffect, useRef, useState, type ReactNode } from 'react';
import { DateField } from '../../../shared/DateField';
import {
  FULL_DAY, PRESETS, endOptions, rangeLabel, rangeProblem, startOptions, timeLabel, windowLabel, windowProblem,
  type DateRange, type PresetId, type TimeWindow,
} from '../../services/dashboardPeriod';
import { Button, Icon, errorBoxClass, inputClass } from '../../../ui';
import { KebabMenu } from './KebabMenu';

const chip =
  'inline-flex min-h-10 items-center gap-2 rounded-full border border-line bg-surface px-3.5 text-sm text-ink hover:bg-raised focus-visible:outline focus-visible:outline-2 focus-visible:outline-live';
const field = `${inputClass} relative flex w-full items-center text-sm`;
const select = `${inputClass} w-full text-sm`;

function Popover({ label, text, children }: { label: string; text: string; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);
  return (
    <div ref={root} className="relative">
      <button type="button" className={chip} aria-label={label} aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen((o) => !o)}>
        <span>{text}</span>
        <Icon name="chevron-down" className="h-4 w-4 text-ink-3" />
      </button>
      {open ? (
        <div role="dialog" aria-label={label} className="absolute left-0 top-12 z-30 w-72 rounded-xl border border-line bg-raised p-3">
          {children(() => setOpen(false))}
        </div>
      ) : null}
    </div>
  );
}

function DatePicker({
  preset, range, onPick,
}: {
  preset: PresetId;
  range: DateRange;
  onPick: (p: PresetId, custom?: DateRange) => void;
}) {
  const [custom, setCustom] = useState(range);
  const problem = rangeProblem(custom);
  return (
    <Popover label="Date range" text={rangeLabel(range)}>
      {(close) => (
        <div>
          <ul className="grid grid-cols-2 gap-1 rounded-xl bg-surface p-1">
            {PRESETS.filter((p) => p.id !== 'custom').map((p) => (
              <li key={p.id}>
                <button
                  type="button"
                  aria-pressed={preset === p.id}
                  onClick={() => {
                    onPick(p.id);
                    close();
                  }}
                  className={`w-full rounded-lg px-2 py-1.5 text-left text-sm active:translate-y-px ${preset === p.id ? 'bg-ink font-semibold text-canvas' : 'text-ink-2 hover:bg-raised'}`}
                >
                  {p.label}
                </button>
              </li>
            ))}
          </ul>
          <div className="mt-3 border-t border-line pt-3">
            <p className={`mb-2 text-sm ${preset === 'custom' ? 'font-medium' : ''}`}>Custom range</p>
            <div className="grid grid-cols-2 gap-2">
              <label className="text-xs text-ink-3">
                From
                <DateField aria-label="From date" className={field} value={custom.from} onChange={(from) => setCustom((c) => ({ ...c, from }))} />
              </label>
              <label className="text-xs text-ink-3">
                To
                <DateField aria-label="To date" className={field} value={custom.to} onChange={(to) => setCustom((c) => ({ ...c, to }))} />
              </label>
            </div>
            {problem ? (
              <p role="alert" className={`mt-1 text-xs ${errorBoxClass}`}>
                {problem}
              </p>
            ) : null}
            <Button
              variant="primary"
              disabled={problem !== null}
              onClick={() => {
                onPick('custom', custom);
                close();
              }}
              className="mt-2"
            >
              Apply range
            </Button>
          </div>
        </div>
      )}
    </Popover>
  );
}

function TimePicker({ window: w, onChange }: { window: TimeWindow; onChange: (w: TimeWindow) => void }) {
  const problem = windowProblem(w);
  return (
    <Popover label="Time of day" text={windowLabel(w)}>
      {() => (
        <div>
          <div className="grid grid-cols-2 gap-2">
            <label className="text-xs text-ink-3">
              From
              <select aria-label="Start time" className={select} value={w.from} onChange={(e) => onChange({ ...w, from: e.target.value })}>
                {startOptions().map((t) => (
                  <option key={t} value={t}>
                    {timeLabel(t)}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-xs text-ink-3">
              To
              <select aria-label="End time" className={select} value={w.to} onChange={(e) => onChange({ ...w, to: e.target.value })}>
                {endOptions().map((t) => (
                  <option key={t} value={t}>
                    {timeLabel(t)}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {problem ? (
            <p role="alert" className={`mt-1 text-xs ${errorBoxClass}`}>
              {problem}
            </p>
          ) : null}
          <Button onClick={() => onChange(FULL_DAY)} className="mt-2">
            Whole day
          </Button>
        </div>
      )}
    </Popover>
  );
}

/** Outlet, date range, comparison and time-of-day chips, and the page menu. */
export function DashboardToolbar({
  shopName, preset, range, onPick, compare, onCompare, window, onWindow, onDownloadAll,
}: {
  shopName: string;
  preset: PresetId;
  range: DateRange;
  onPick: (p: PresetId, custom?: DateRange) => void;
  /** Null when the comparison is off. */
  compare: DateRange | null;
  onCompare: (on: boolean) => void;
  window: TimeWindow;
  onWindow: (w: TimeWindow) => void;
  onDownloadAll: (kind: 'xlsx' | 'pdf') => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2" role="toolbar" aria-label="Dashboard filters">
      <span className={`${chip} cursor-default hover:bg-surface`} data-testid="outlet-chip">
        {shopName}
      </span>
      <DatePicker key={`${range.from}${range.to}${preset}`} preset={preset} range={range} onPick={onPick} />
      {compare ? (
        <span className={`${chip} hover:bg-surface`} data-testid="compare-chip">
          {`Compared to previous period: ${rangeLabel(compare)}`}
          <button type="button" aria-label="Turn off comparison" onClick={() => onCompare(false)} className="rounded-full px-1 text-ink-3 hover:bg-raised">
            ×
          </button>
        </span>
      ) : (
        <button type="button" className={chip} onClick={() => onCompare(true)}>
          Compare to previous period
        </button>
      )}
      <TimePicker window={window} onChange={onWindow} />
      <div className="ml-auto">
        <KebabMenu
          label="Dashboard menu"
          items={[
            { label: 'Download all (Excel)', onSelect: () => onDownloadAll('xlsx') },
            { label: 'Download all (PDF)', onSelect: () => onDownloadAll('pdf') },
          ]}
        />
      </div>
    </div>
  );
}
