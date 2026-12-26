import { PICKUP_MINUTES } from '../domain/time';

const pad = (n: number): string => String(n).padStart(2, '0');

/** Every pickup time of the day, `00:00` to `23:45`, in steps of 15 minutes. */
export function pickupTimeOptions(): string[] {
  const out: string[] = [];
  for (let h = 0; h < 24; h++) for (const m of PICKUP_MINUTES) out.push(`${pad(h)}:${pad(m)}`);
  return out;
}

const DEFAULT_CLASS =
  'min-h-12 w-full rounded-xl border border-line bg-sunk px-3 text-lg font-normal text-ink focus:border-live focus:outline-none focus:ring-2 focus:ring-live/30';

/**
 * A pickup time chosen from a list at :00, :15, :30 and :45. A value outside the list (an older order
 * saved with other minutes) stays selectable so it still displays and can be kept.
 */
export function TimeSelect({
  value,
  onChange,
  id,
  'aria-label': ariaLabel,
  className,
}: {
  value: string;
  onChange: (hhmm: string) => void;
  id?: string;
  'aria-label'?: string;
  className?: string;
}) {
  const options = pickupTimeOptions();
  const legacy = value !== '' && !options.includes(value);
  return (
    <select id={id} aria-label={ariaLabel} value={value} onChange={(e) => onChange(e.target.value)} className={className ?? DEFAULT_CLASS}>
      <option value="">Choose time</option>
      {legacy && <option value={value}>{value}</option>}
      {options.map((t) => (
        <option key={t} value={t}>
          {t}
        </option>
      ))}
    </select>
  );
}
