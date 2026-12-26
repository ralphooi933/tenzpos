import { useEffect, useId, useRef, useState } from 'react';
import { inputClass } from '../../../ui';

export interface SearchOption {
  id: string;
  label: string;
}

/** A select you can type in: shows the chosen option, filters the list as you type, picks with a tap or Enter. */
export function SearchSelect({
  label, options, value, onChange,
}: {
  label: string;
  options: SearchOption[];
  value: string | null;
  onChange: (id: string) => void;
}) {
  const uid = useId();
  const root = useRef<HTMLDivElement>(null);
  const chosen = options.find((o) => o.id === value) ?? null;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const shown = (q === '' ? options : options.filter((o) => o.label.toLowerCase().includes(q))).slice(0, 50);

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [open]);

  function pick(o: SearchOption) {
    onChange(o.id);
    setQuery('');
    setOpen(false);
  }

  return (
    <div ref={root} className="relative text-sm">
      <label htmlFor={`${uid}-in`} className="flex items-center gap-2">
        <span className="text-ink-2">{label}</span>
        <input
          id={`${uid}-in`}
          type="search"
          role="combobox"
          aria-expanded={open}
          aria-controls={`${uid}-list`}
          aria-autocomplete="list"
          autoComplete="off"
          placeholder={chosen && !open ? chosen.label : 'Search...'}
          value={open ? query : chosen?.label ?? ''}
          className={`${inputClass} w-56`}
          onFocus={() => {
            setQuery('');
            setOpen(true);
          }}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setOpen(false);
            else if (e.key === 'Enter' && shown[0]) {
              e.preventDefault();
              pick(shown[0]);
            }
          }}
        />
      </label>
      {open ? (
        <ul id={`${uid}-list`} role="listbox" aria-label={label} className="absolute z-20 mt-1 max-h-64 w-72 overflow-auto rounded-xl border border-line bg-raised py-1">
          {shown.length === 0 ? <li className="px-3 py-2 text-ink-3">Nothing matches.</li> : null}
          {shown.map((o) => (
            <li key={o.id} role="option" aria-selected={o.id === value}>
              <button type="button" className="min-h-12 w-full px-3 text-left hover:bg-surface" onClick={() => pick(o)}>
                {o.label}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
