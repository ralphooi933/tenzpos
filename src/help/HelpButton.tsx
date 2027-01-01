// The Help button of a screen. The panel and its articles are loaded only when asked for, so no screen is slower for having it.
import { useState } from 'react';
import { lazyOr } from '../shared/LoadBoundary';
import type { Reader } from './content';
import type { SendQuestion } from './questions';

const HelpPanel = lazyOr(() => import('./HelpPanel'), 'Help');

export function HelpButton({ screen, reader, send, onGo, className = '' }: { screen: string; reader: Reader; send?: SendQuestion | null; onGo?: (path: string) => void; className?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        aria-label="Help for this page"
        title="Help for this page"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
        className={`flex h-11 shrink-0 items-center justify-center gap-2 rounded-full border border-line bg-surface px-3 text-base font-semibold text-ink-2 hover:bg-raised hover:text-ink print:hidden ${className}`}
      >
        <span aria-hidden="true" className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-live text-sm font-bold text-on-strong">?</span>
        Help
      </button>
      {open && (
        <HelpPanel screen={screen} reader={reader} send={send} onClose={() => setOpen(false)} {...(onGo ? { onGo: (path: string) => (setOpen(false), onGo(path)) } : {})} />
      )}
    </>
  );
}
