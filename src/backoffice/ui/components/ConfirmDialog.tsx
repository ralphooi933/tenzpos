import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '../../../ui';
import { Field, inputClass } from './Field';

/**
 * A modal confirmation. With `confirmText`, the confirm button stays disabled until that exact
 * text is typed (used for destructive actions).
 */
export function ConfirmDialog({
  title,
  body,
  confirmText,
  onConfirm,
  onCancel,
}: {
  title: string;
  body: ReactNode;
  confirmText?: string;
  onConfirm(): void | Promise<void>;
  onCancel(): void;
}) {
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    cancelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onCancel]);
  const ready = (confirmText === undefined || typed === confirmText) && !busy;

  async function confirm() {
    setBusy(true);
    try {
      await onConfirm();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div role="dialog" aria-modal="true" aria-labelledby="confirm-title" className="w-full max-w-md rounded-2xl border border-line bg-surface p-5">
        <h2 id="confirm-title" className="text-lg font-bold tracking-tight">
          {title}
        </h2>
        <div className="mt-2 text-ink-2">{body}</div>
        {confirmText !== undefined ? (
          <div className="mt-3">
            <Field label={`Type ${confirmText} to confirm`}>
              <input className={inputClass} value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
            </Field>
          </div>
        ) : null}
        <div className="mt-4 flex justify-end gap-2">
          <Button ref={cancelRef} onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="danger" disabled={!ready} onClick={() => void confirm()}>
            Confirm
          </Button>
        </div>
      </div>
    </div>
  );
}
