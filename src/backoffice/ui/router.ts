import { useCallback, useSyncExternalStore } from 'react';

function subscribe(onChange: () => void): () => void {
  window.addEventListener('hashchange', onChange);
  return () => window.removeEventListener('hashchange', onChange);
}

const snapshot = (): string => window.location.hash;

/** The current route (`#/catalog` gives `/catalog`; empty gives `/`) and a function to change it. */
export function useRoute(): [path: string, go: (path: string) => void] {
  const hash = useSyncExternalStore(subscribe, snapshot, () => '');
  const go = useCallback((path: string) => {
    window.location.hash = `#${path}`;
  }, []);
  return [hash.replace(/^#/, '') || '/', go];
}
