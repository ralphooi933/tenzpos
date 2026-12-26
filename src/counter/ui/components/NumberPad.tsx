import { useRef } from 'react';
import { formatRM, type Sen } from '../../../domain';
import { usePadKeys } from '../useKeys';

const KEY =
  'min-h-[clamp(48px,8vh,64px)] rounded-2xl border border-line bg-surface text-2xl font-semibold text-ink transition-transform hover:bg-raised active:scale-[0.97] active:bg-raised disabled:opacity-50';
const MAX_SEN = 99_999_999;

/** Money entry: digits build sen, so 1 0 0 0 0 reads RM 100.00. Controlled by integer sen. */
export function NumberPad({
  value,
  onChange,
  disabled = false,
}: {
  value: Sen;
  onChange: (sen: Sen) => void;
  disabled?: boolean;
}) {
  function append(digits: string) {
    const next = Number(String(value) + digits);
    if (Number.isSafeInteger(next) && next <= MAX_SEN) onChange(next);
  }
  const ref = useRef<HTMLDivElement>(null);
  usePadKeys(ref, {
    digit: (d) => !disabled && append(d),
    back: () => !disabled && onChange(Math.floor(value / 10)),
  });
  return (
    <div ref={ref} data-testid="number-pad" className="w-80 max-w-full">
      <div
        data-testid="number-pad-display"
        className="mb-2 rounded-2xl bg-sunk px-4 py-2 text-right text-4xl font-bold tabular-nums text-ink"
      >
        {formatRM(value)}
      </div>
      <div className="grid grid-cols-3 gap-2">
        {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => (
          <button key={d} type="button" disabled={disabled} className={KEY} onClick={() => append(d)}>
            {d}
          </button>
        ))}
        <button type="button" disabled={disabled} className={KEY} onClick={() => append('00')}>
          00
        </button>
        <button type="button" disabled={disabled} className={KEY} onClick={() => append('0')}>
          0
        </button>
        <button type="button" disabled={disabled} aria-label="Backspace" className={KEY} onClick={() => onChange(Math.floor(value / 10))}>
          ⌫
        </button>
        <button type="button" disabled={disabled} aria-label="Clear" className={`${KEY} col-span-3 text-xl`} onClick={() => onChange(0)}>
          Clear
        </button>
      </div>
    </div>
  );
}
