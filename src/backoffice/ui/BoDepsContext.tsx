import { createContext, useContext, type ReactNode } from 'react';
import type { BoDeps } from '../deps';

const Ctx = createContext<BoDeps | null>(null);

export function BoDepsProvider({ deps, children }: { deps: BoDeps; children: ReactNode }) {
  return <Ctx.Provider value={deps}>{children}</Ctx.Provider>;
}

export function useBoDeps(): BoDeps {
  const deps = useContext(Ctx);
  if (!deps) throw new Error('useBoDeps must be used inside a BoDepsProvider');
  return deps;
}
