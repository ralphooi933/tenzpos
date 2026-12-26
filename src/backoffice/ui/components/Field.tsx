import type { ReactNode } from 'react';
import { errorBoxClass, inputClass } from '../../../ui';

export { inputClass };

/** A labelled input wrapper: the label text names the input it wraps; an error sits under it. */
export function Field({ label, error, children }: { label: string; error?: string | null; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <label className="flex flex-col gap-1">
        <span className="text-sm font-medium text-ink-2">{label}</span>
        {children}
      </label>
      {error ? (
        <p role="alert" className={`text-sm ${errorBoxClass}`}>
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** The box a `DateField` draws in the back office: the input look, at least 48px tall. */
export const dateBoxClass = `${inputClass} relative flex items-center`;
