import { useSyncExternalStore } from 'react';
import { appMode, subscribeMode, type Edition } from './mode';

/** The edition, redrawing the caller when it changes. */
export function useEdition(): Edition {
  return useSyncExternalStore(subscribeMode, () => appMode().edition);
}
