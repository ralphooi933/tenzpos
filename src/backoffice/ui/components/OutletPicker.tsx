import type { OutletSet } from '../../services/outlets';
import { inputClass } from './Field';

/**
 * Chooses an outlet, or "All outlets" (value null) when `allLabel` is given. Draws nothing for a shop with one outlet,
 * so a single-outlet shop's screens look exactly as they did before outlets existed.
 */
export function OutletPicker({
  outlets,
  value,
  onChange,
  allLabel = 'All outlets',
  label = 'Outlet',
  className = '',
}: {
  outlets: OutletSet | null;
  value: string | null;
  onChange(id: string | null): void;
  /** The text of the "every outlet" choice; pass null for a picker that must choose one outlet. */
  allLabel?: string | null;
  label?: string;
  className?: string;
}) {
  if (!outlets?.multi) return null;
  // A switched-off outlet stays choosable while it is the one on screen (its history is still readable).
  const choices = outlets.all.filter((o) => o.active || o.id === value);
  return (
    <label className={`flex items-center gap-2 text-sm text-ink-2 ${className}`}>
      <span>{label}</span>
      <select
        aria-label={label}
        className={`${inputClass} w-auto`}
        value={value ?? ''}
        onChange={(e) => onChange(e.target.value === '' ? null : e.target.value)}
      >
        {allLabel !== null ? <option value="">{allLabel}</option> : null}
        {choices.map((o) => (
          <option key={o.id} value={o.id}>
            {o.name}
            {o.active ? '' : ' (off)'}
          </option>
        ))}
      </select>
    </label>
  );
}
