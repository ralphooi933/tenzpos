import { useCallback, useState } from 'react';
import { useBoDeps } from './BoDepsContext';

/**
 * One id for one filled-in form, from when it is opened until its save is confirmed (then call `renew`). Closing or
 * reloading the form drops it. A retry after a lost answer sends the same id, so the server does it once.
 */
export function useFormId(): [string, () => void] {
  const deps = useBoDeps();
  const [id, setId] = useState(() => deps.newId());
  return [id, useCallback(() => setId(deps.newId()), [deps])];
}
