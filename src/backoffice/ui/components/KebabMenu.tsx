import { useEffect, useId, useRef, useState } from 'react';
import { Icon } from '../../../ui';

export interface MenuItem {
  label: string;
  onSelect: () => void;
  /** When set, the item is shown but cannot be chosen; the text explains why (as its title). */
  disabledReason?: string;
}

/** A three-dot button that opens a small menu; closes on a choice, Escape or a click elsewhere. */
export function KebabMenu({ label, items, align = 'right' }: { label: string; items: MenuItem[]; align?: 'left' | 'right' }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const id = useId();

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);

  return (
    <div ref={root} className="relative">
      <button
        type="button"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen((o) => !o)}
        className="flex h-8 w-8 items-center justify-center rounded-lg text-ink-3 hover:bg-raised hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-live"
      >
        <Icon name="more" className="h-4 w-4" />
      </button>
      {open ? (
        <div
          id={id}
          role="menu"
          aria-label={label}
          className={`absolute top-9 z-20 w-48 rounded-xl border border-line bg-raised py-1 text-sm ${align === 'right' ? 'right-0' : 'left-0'}`}
        >
          {items.map((it) => (
            <button
              key={it.label}
              type="button"
              role="menuitem"
              disabled={it.disabledReason !== undefined}
              title={it.disabledReason}
              className="block w-full px-3 py-2 text-left text-ink hover:bg-surface disabled:cursor-not-allowed disabled:text-ink-3 disabled:hover:bg-transparent"
              onClick={() => {
                setOpen(false);
                it.onSelect();
              }}
            >
              {it.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
