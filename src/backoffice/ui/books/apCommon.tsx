import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { errorBoxClass } from '../../../ui';
import { apInfo, type ApInfo } from '../../services/ap';
import { useBoDeps } from '../BoDepsContext';
import { useShop } from '../ShopContext';
import { messageOf } from '../errors';

/** The supplier list and the choices every bill screen needs. */
export function useApInfo() {
  const deps = useBoDeps();
  const [info, setInfo] = useState<ApInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      setInfo(await apInfo(deps));
      setError(null);
    } catch (e) {
      setError(messageOf(e));
    }
  }, [deps]);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { info, error, reload };
}

export function ApPage({ title, intro, info, error, action, children }: {
  title: string; intro: string; info: ApInfo | null; error: string | null; action?: ReactNode; children: ReactNode;
}) {
  const { readOnly } = useShop();
  return (
    <section>
      <div className="flex flex-wrap items-center justify-between gap-3 print:hidden">
        <h1 className="text-[26px] font-[750] tracking-tight">{title}</h1>
        {info?.setUp && info.available && !readOnly ? action : null}
      </div>
      <p className="mt-1 max-w-2xl text-sm text-ink-2 print:hidden">{intro}</p>
      {error ? <p role="alert" className={`mt-3 ${errorBoxClass}`}>{error}</p> : null}
      {!info && !error ? <p className="mt-3 text-ink-2">Loading...</p> : null}
      {info && !info.available ? <p className="mt-3">Bookkeeping is not part of this shop's plan.</p> : null}
      {info && info.available && !info.setUp ? (
        <p className="mt-3">
          Bookkeeping has not been started yet. <a className="underline" href="#/books">Start it on the Overview screen.</a>
        </p>
      ) : null}
      {info?.setUp ? <div className="mt-3 flex flex-col gap-3">{children}</div> : null}
    </section>
  );
}

export const tableClass = 'w-full max-w-4xl text-left text-sm';
export const headClass = 'border-b border-line text-ink-2';
export const rowClass = 'border-b border-line';
