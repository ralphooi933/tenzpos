import type { ReactNode } from 'react';

type Tone = 'neutral' | 'live' | 'preorder' | 'warn' | 'danger' | 'success';

const TONE: Record<Tone, string> = {
  neutral: 'bg-raised text-ink-2',
  live: 'bg-live/15 text-live',
  preorder: 'bg-preorder/15 text-preorder-ink',
  warn: 'bg-warn/15 text-warn',
  danger: 'bg-danger/15 text-danger',
  success: 'bg-success/15 text-success',
};

export function Badge({ tone, children }: { tone: Tone; children?: ReactNode }) {
  return (
    <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-bold ${TONE[tone]}`}>
      {children}
    </span>
  );
}
