import { useRef, useState } from 'react';
import { usePadKeys } from '../useKeys';
import { errorBoxClass } from '../../../ui';
import { PinError } from '../../services/errors';

const KEY =
  'h-[clamp(44px,10vh,76px)] rounded-2xl border border-line bg-surface text-3xl font-semibold text-ink transition-transform hover:bg-raised active:scale-[0.97] active:bg-raised disabled:opacity-50';

/** Six-dot PIN entry. `onSubmit` should reject with PinError on failure; success is handled by the caller. */
export function PinPad({ onSubmit }: { onSubmit: (pin: string) => Promise<void> }) {
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(value: string) {
    setBusy(true);
    try {
      await onSubmit(value);
    } catch (e) {
      if (e instanceof PinError) {
        setError(e.reason === 'locked' ? 'Too many tries — wait 5 minutes' : 'Wrong PIN');
      } else {
        setError('Something went wrong');
      }
      setPin('');
    } finally {
      setBusy(false);
    }
  }

  function press(d: string) {
    if (busy || pin.length >= 6) return;
    setError(null);
    const next = pin + d;
    setPin(next);
    if (next.length === 6) void submit(next);
  }

  const ref = useRef<HTMLDivElement>(null);
  usePadKeys(ref, { digit: press, back: () => !busy && setPin((p) => p.slice(0, -1)) });

  return (
    <div ref={ref} className="w-full max-w-80">
      <div className="mb-3 flex justify-center gap-3" aria-hidden="true">
        {Array.from({ length: 6 }, (_, i) => (
          <span key={i} className={`h-[18px] w-[18px] rounded-full ${i < pin.length ? 'bg-ink' : 'bg-line'}`} />
        ))}
      </div>
      <p role="alert" className={`mb-3 min-h-6 text-center text-lg font-medium ${error ? errorBoxClass : ''}`}>
        {error}
      </p>
      <div className="grid grid-cols-3 gap-3">
        {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => (
          <button key={d} type="button" className={KEY} disabled={busy} onClick={() => press(d)}>
            {d}
          </button>
        ))}
        <button
          type="button"
          aria-label="Clear"
          disabled={busy}
          className={`${KEY} text-xl`}
          onClick={() => {
            setPin('');
            setError(null);
          }}
        >
          Clear
        </button>
        <button type="button" className={KEY} disabled={busy} onClick={() => press('0')}>
          0
        </button>
        <button type="button" aria-label="Backspace" disabled={busy} className={KEY} onClick={() => setPin((p) => p.slice(0, -1))}>
          ⌫
        </button>
      </div>
    </div>
  );
}
