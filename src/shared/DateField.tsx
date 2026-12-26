import { useRef, type CSSProperties } from 'react';
import { formatDateDMY } from '../domain/time';

const BOX =
  'relative flex min-h-12 w-full items-center rounded-xl border border-line bg-sunk px-3 text-lg font-normal text-ink focus-within:border-live focus-within:ring-2 focus-within:ring-live/30';

const OVERLAY: CSSProperties = { position: 'absolute', inset: 0, width: '100%', height: '100%', opacity: 0, cursor: 'pointer', zIndex: 5 };

/**
 * A date picker that always shows dd/mm/yyyy, whatever the device's locale. A transparent native
 * date input sits on top of the box, so a tap opens the system picker; underneath it a read-only
 * field shows the date as text (it is hidden from assistive tech and carries no label text).
 * `value` and `onChange` carry ISO `YYYY-MM-DD` (empty when nothing is chosen).
 */
export function DateField({
  value,
  onChange,
  id,
  'aria-label': ariaLabel,
  min,
  max,
  className,
  placeholder = 'dd/mm/yyyy',
  clearable = false,
}: {
  value: string;
  onChange: (iso: string) => void;
  id?: string;
  'aria-label'?: string;
  min?: string;
  max?: string;
  /** Replaces the box styling (keep it at least 48px tall). */
  className?: string;
  placeholder?: string;
  /** Shows a Clear button while a date is chosen, for optional dates. */
  clearable?: boolean;
}) {
  const ref = useRef<HTMLInputElement>(null);
  return (
    <div className={className ?? BOX}>
      {/* The native input comes first so a wrapping <label> names it, not the display field. */}
      <input
        ref={ref}
        id={id}
        type="date"
        aria-label={ariaLabel}
        value={value}
        min={min}
        max={max}
        style={OVERLAY}
        onChange={(e) => onChange(e.target.value)}
        onClick={() => {
          try {
            ref.current?.showPicker?.();
          } catch {
            // Some browsers refuse showPicker; the native tap still opens the picker.
          }
        }}
      />
      <input
        type="text"
        readOnly
        tabIndex={-1}
        aria-hidden="true"
        value={value === '' ? '' : formatDateDMY(value)}
        placeholder={placeholder}
        className="pointer-events-none w-full min-w-0 flex-1 bg-transparent p-0 text-inherit placeholder:text-ink-3 focus:outline-none"
      />
      {clearable && value !== '' && (
        <button
          type="button"
          aria-label="Clear date"
          onClick={() => onChange('')}
          className="relative z-10 ml-auto flex min-h-12 min-w-12 items-center justify-center text-ink-3"
        >
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <path d="M3 3l10 10M13 3L3 13" />
          </svg>
        </button>
      )}
    </div>
  );
}
