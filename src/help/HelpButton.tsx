// The "?" of a screen. The panel and its articles are loaded only when asked for, so no screen is slower for having it.
import { useState } from 'react';
import { lazyOr } from '../shared/LoadBoundary';
import type { Reader } from './content';
import type { SendQuestion } from './questions';

const HelpPanel = lazyOr(() => import('./HelpPanel'), 'Help');

export function HelpButton({ screen, reader, send, className = '' }: { screen: string; reader: Reader; send?: SendQuestion | null; className?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        aria-label="Help for this page"
        title="Help for this page"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
        className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-line bg-surface text-lg font-bold text-ink-2 hover:bg-raised hover:text-ink print:hidden ${className}`}
      >
        ?
      </button>
      {open && (
        <HelpPanel screen={screen} reader={reader} send={send} onClose={() => setOpen(false)} />
      )}
    </>
  );
}
