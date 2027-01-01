import { useEffect, useRef, type ReactNode } from 'react';
import { Icon } from '../../../ui';

export function Dialog({
  title,
  onClose,
  size = 'md',
  front = false,
  children,
}: {
  title: string;
  onClose?: () => void;
  size?: 'md' | 'lg';
  /** Stays above any other open dialog, wherever it is rendered, and takes Escape alone. */
  front?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (front) e.stopPropagation();
      onCloseRef.current?.();
    };
    document.addEventListener('keydown', onKey, front);
    return () => {
      document.removeEventListener('keydown', onKey, front);
      previous?.focus?.();
    };
  }, [front]);

  return (
    <div className={`fixed inset-0 ${front ? 'z-[60]' : 'z-50'} flex items-center justify-center bg-black/60 p-4 max-sm:p-2`}>
      <div
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={`max-h-full w-full overflow-y-auto rounded-2xl bg-raised p-8 text-ink max-sm:p-4 shadow-xl ring-1 ring-line outline-none ${
          size === 'lg' ? 'max-w-4xl' : 'max-w-md'
        }`}
      >
        <div className="mb-5 flex items-center justify-between">
          <h2 className="text-2xl font-bold text-ink">{title}</h2>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="flex min-h-12 min-w-12 items-center justify-center rounded-full text-ink-2 hover:bg-surface"
            >
              <Icon name="x" className="h-6 w-6" />
            </button>
          )}
        </div>
        {children}
      </div>
    </div>
  );
}
