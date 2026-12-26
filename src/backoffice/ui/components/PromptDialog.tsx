import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Button } from '../../../ui';
import { Field, inputClass } from './Field';

/** A modal that asks for one line of text, prefilled and selected. Esc or Cancel closes it. */
export function PromptDialog({
  title,
  label,
  initial,
  confirmLabel,
  onSubmit,
  onCancel,
}: {
  title: string;
  label: string;
  initial: string;
  confirmLabel: string;
  onSubmit(value: string): void | Promise<void>;
  onCancel(): void;
}) {
  const [value, setValue] = useState(initial);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLInputElement>(null);

  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onCancel]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (value.trim() === '' || busy) return;
    setBusy(true);
    try {
      await onSubmit(value.trim());
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby="prompt-title"
        onSubmit={(e) => void submit(e)}
        className="w-full max-w-md rounded-2xl border border-line bg-surface p-5"
      >
        <h2 id="prompt-title" className="text-lg font-bold tracking-tight">
          {title}
        </h2>
        <div className="mt-3">
          <Field label={label}>
            <input ref={ref} className={inputClass} value={value} onChange={(e) => setValue(e.target.value)} />
          </Field>
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <Button onClick={onCancel}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={value.trim() === '' || busy}>
            {confirmLabel}
          </Button>
        </div>
      </form>
    </div>
  );
}
