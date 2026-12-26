import { useId, type ReactNode } from 'react';

/** A dashboard card: a titled region, with an optional control at the right of the heading. */
export function Panel({ title, children, className = '', action }: { title: string; children: ReactNode; className?: string; action?: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className={`rounded-2xl border border-line bg-surface p-4 ${className}`}>
      <div className="flex items-center justify-between gap-3">
        <h2 id={id} className="text-xs font-bold uppercase tracking-wide text-ink-3">
          {title}
        </h2>
        {action}
      </div>
      <div className="mt-3">{children}</div>
    </section>
  );
}
