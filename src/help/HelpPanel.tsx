// Help in a panel over the screen, which stays as it was underneath.
import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../ui';
import { HelpBody, type HelpBodyProps } from './HelpBody';

export default function HelpPanel({ onClose, ...body }: HelpBodyProps & { onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    // Caught before anything underneath hears it: Escape closes help only, not the box it was opened from.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close.current();
        return;
      }
      if (e.key !== 'Tab' || !ref.current) return;
      const all = [...ref.current.querySelectorAll<HTMLElement>('a[href], button, input')];
      const first = all[0];
      const last = all[all.length - 1];
      const at = document.activeElement;
      if (!first || !last) return;
      if (e.shiftKey ? at === first || at === ref.current : at === last) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      before?.focus?.();
    };
  }, []);

  // On the body: a read-only screen's disabled fieldset, or a hidden counter, must not reach it.
  return createPortal(
    <div className="fixed inset-0 z-[70] flex justify-end bg-black/50 print:hidden" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Help" className="flex h-full w-full flex-col bg-sunk text-ink shadow-xl outline-none sm:max-w-md">
        <div className="flex items-center justify-between border-b border-line-soft p-3">
          <h1 className="text-lg font-bold">Help</h1>
          <button type="button" onClick={onClose} aria-label="Close help" className="flex min-h-11 min-w-11 items-center justify-center rounded-full text-ink-2 hover:bg-surface">
            <Icon name="x" className="h-6 w-6" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          <HelpBody {...body} />
        </div>
      </div>
    </div>,
    document.body,
  );
}
