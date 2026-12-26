import type { ReactNode } from 'react';
import { Icon } from '../../../ui';

/** A screen reached from Settings, with a way back. */
export function SubScreen({ onBack, children }: { onBack: () => void; children: ReactNode }) {
  return (
    <>
      <div className="px-6 pt-4">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex min-h-12 items-center gap-1 rounded-xl px-2 text-base font-semibold text-ink-2 hover:bg-surface"
        >
          <Icon name="chevron-down" className="h-4 w-4 rotate-90" />
          Back to Settings
        </button>
      </div>
      {children}
    </>
  );
}
