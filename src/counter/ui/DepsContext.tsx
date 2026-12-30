import { createContext, useContext, type ReactNode } from 'react';
import type { Deps } from '../services/deps';

const DepsContext = createContext<Deps | null>(null);

export function DepsProvider({ deps, children }: { deps: Deps; children: ReactNode }) {
  return <DepsContext.Provider value={deps}>{children}</DepsContext.Provider>;
}

/** For a part that can also be drawn on its own: null outside the app. */
export const useOptionalDeps = (): Deps | null => useContext(DepsContext);

export function useDeps(): Deps {
  const deps = useContext(DepsContext);
  if (!deps) throw new Error('useDeps must be used inside a DepsProvider');
  return deps;
}
