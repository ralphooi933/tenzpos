import { useCallback, useEffect, useState } from 'react';
import { loadOutlets, type OutletSet } from '../services/outlets';
import { useBoDeps } from './BoDepsContext';

/** The shop's outlets: loading, failed (error), or loaded (data). A failed load is NOT a single-outlet shop. */
export interface OutletsState {
  loading: boolean;
  error: string | null;
  data: OutletSet | null;
  retry: () => void;
}

export function useOutletsState(): OutletsState {
  const deps = useBoDeps();
  const [tick, setTick] = useState(0);
  const [st, setSt] = useState<{ loading: boolean; error: string | null; data: OutletSet | null }>({ loading: true, error: null, data: null });
  useEffect(() => {
    let live = true;
    setSt((s) => ({ ...s, loading: true, error: null }));
    loadOutlets(deps).then(
      (data) => live && setSt({ loading: false, error: null, data }),
      (e: unknown) => live && setSt({ loading: false, error: e instanceof Error && e.message ? e.message : 'unknown error', data: null }),
    );
    return () => {
      live = false;
    };
  }, [deps, tick]);
  const retry = useCallback(() => setTick((t) => t + 1), []);
  return { ...st, retry };
}

/** The loaded outlets, or null while they load or after a failure (the Shell shows the failure and stops outlet screens). */
export function useOutlets(): OutletSet | null {
  return useOutletsState().data;
}
