import { useEffect, useRef } from 'react';
import { Button } from '../../../ui';
import { buildTables, cellText, headerLines, type ExportContext } from '../../services/dashboardExport';
import { metricDef, type MetricKey } from '../../services/dashboardMetrics';

/** The breakdown of one metric in a side panel: by day or hour, by payment method, and by item or discount where they apply. */
export function SummaryPanel({
  metric, ctx, onClose, onExcel, onPdf,
}: {
  metric: MetricKey;
  ctx: ExportContext;
  onClose: () => void;
  onExcel: () => void;
  onPdf: () => void;
}) {
  const def = metricDef(metric);
  const tables = buildTables(metric, ctx);
  const close = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    close.current?.focus();
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-black/60" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <aside role="dialog" aria-modal="true" aria-label={`${def.label} summary`} className="flex h-full w-full max-w-xl flex-col border-l border-line bg-surface">
        <header className="flex items-start justify-between gap-3 border-b border-line p-4">
          <div>
            <h2 className="text-xl font-bold tracking-tight">{`${def.label} summary`}</h2>
            <dl className="mt-1 text-xs text-ink-3">
              {headerLines(def.label, ctx)
                .filter(([k]) => k === 'Period' || k === 'Compared to' || k === 'Time window')
                .map(([k, v]) => (
                  <div key={k} className="flex gap-1">
                    <dt className="font-medium">{`${k}:`}</dt>
                    <dd>{v}</dd>
                  </div>
                ))}
            </dl>
          </div>
          <button
            ref={close}
            type="button"
            aria-label="Close summary"
            onClick={onClose}
            className="flex h-9 w-9 items-center justify-center rounded-lg text-ink-3 hover:bg-raised hover:text-ink"
          >
            ×
          </button>
        </header>
        <div className="flex-1 space-y-6 overflow-y-auto p-4">
          {tables.map((t) => (
            <section key={t.title} aria-label={t.title}>
              <h3 className="mb-1 text-sm font-semibold text-ink-2">{t.title}</h3>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-line text-left text-xs uppercase tracking-wide text-ink-3">
                      {t.columns.map((c) => (
                        <th key={c.header} scope="col" className={`py-1 pr-3 font-medium ${c.kind === 'text' ? '' : 'text-right'}`}>
                          {c.header}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {t.rows.length === 0 ? (
                      <tr>
                        <td colSpan={t.columns.length} className="py-2 text-ink-3">
                          Nothing in this period.
                        </td>
                      </tr>
                    ) : (
                      t.rows.map((r, i) => (
                        <tr key={i} className={`border-b border-line-soft ${r[0] === 'Total' ? 'font-semibold' : ''}`}>
                          {r.map((v, j) => (
                            <td key={j} className={`py-1 pr-3 tabular-nums ${t.columns[j]!.kind === 'text' ? '' : 'text-right'}`}>
                              {cellText(t.columns[j]!.kind, v)}
                            </td>
                          ))}
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          ))}
        </div>
        <footer className="flex gap-2 border-t border-line p-4">
          <Button onClick={onExcel}>Download Excel</Button>
          <Button onClick={onPdf}>Download PDF</Button>
        </footer>
      </aside>
    </div>
  );
}
