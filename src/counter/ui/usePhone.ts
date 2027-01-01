import { useSyncExternalStore } from 'react';

/** Below Tailwind's `sm` (640px): a phone held upright. */
const query = (): MediaQueryList | undefined => window.matchMedia?.('(max-width: 639.98px)');

const subscribe = (changed: () => void): (() => void) => {
  const q = query();
  q?.addEventListener?.('change', changed);
  return () => q?.removeEventListener?.('change', changed);
};

export const usePhone = (): boolean => useSyncExternalStore(subscribe, () => query()?.matches === true);
