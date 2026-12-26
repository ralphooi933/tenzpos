import { FIGURES_DISCLAIMER } from '../../../shared/disclaimer';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { formatRM } from '../../../domain';
import { errorBoxClass } from '../../../ui';
import { booksStatus, updateBooks, type BooksStatus } from '../../services/books';
import { useBoDeps } from '../BoDepsContext';
import { messageOf } from '../errors';
import { useShop } from '../ShopContext';

export const money = (sen: number): string => (sen < 0 ? `-${formatRM(-sen)}` : formatRM(sen));

const KEY = 'tenzpos.accountantView';

/** Debits, credits and account numbers are shown only to people who ask for them. Remembered on this computer. */
export function useAccountantView(): [boolean, (v: boolean) => void] {
  const [on, setOn] = useState(() => {
    try {
      return localStorage.getItem(KEY) === '1';
    } catch {
      return false;
    }
  });
  const set = useCallback((v: boolean) => {
    setOn(v);
    try {
      localStorage.setItem(KEY, v ? '1' : '0');
    } catch {
      // Not remembered: fine.
    }
  }, []);
  return [on, set];
}

export function AccountantToggle({ on, onChange }: { on: boolean; onChange(v: boolean): void }) {
  return (
    <label className="flex items-center gap-2 text-sm font-medium text-ink-2">
      <input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked)} />
      Accountant view
    </label>
  );
}

/**
 * Where the books stand. Opening a screen also records what is waiting first (a Solo tablet has no nightly job), so the
 * figures shown are up to date.
 */
export function useBooksStatus() {
  const deps = useBoDeps();
  const { readOnly } = useShop();
  const [status, setStatus] = useState<BooksStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      let next = await booksStatus(deps);
      if (!readOnly && next.enabled && next.available && next.waiting) {
        // A failure here still shows the figures there are, with what is waiting.
        await updateBooks(deps).catch(() => undefined);
        next = await booksStatus(deps);
      }
      setStatus(next);
      setError(null);
    } catch (e) {
      setError(messageOf(e));
    }
  }, [deps, readOnly]);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { status, setStatus, error, reload };
}

/** The frame of every bookkeeping screen. `needsSetUp`: the screen has nothing to show before bookkeeping is started. */
export function BooksPage({
  title, intro, status, error, needsSetUp = true, disclaimer = false, action, children,
}: {
  title: string;
  intro: string;
  status: BooksStatus | null;
  error: string | null;
  needsSetUp?: boolean;
  /** On screens whose figures go to a tax agent, a bank or the government. */
  disclaimer?: boolean;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-[26px] font-[750] tracking-tight">{title}</h1>
        {action}
      </div>
      <p className="mt-1 text-sm text-ink-2">{intro}</p>
      {disclaimer ? <p role="note" className="mt-1 text-sm text-ink-2">{FIGURES_DISCLAIMER}</p> : null}
      {error ? <p role="alert" className={`mt-3 ${errorBoxClass}`}>{error}</p> : null}
      {!status && !error ? <p className="mt-3 text-ink-2">Loading...</p> : null}
      {status && needsSetUp && !status.setUp ? (
        <p className="mt-3">
          Bookkeeping has not been started yet. <a className="underline" href="#/books">Start it on the Overview screen.</a>
        </p>
      ) : null}
      {status && (!needsSetUp || status.setUp) ? <div className="mt-3 flex flex-col gap-3">{children}</div> : null}
    </section>
  );
}
