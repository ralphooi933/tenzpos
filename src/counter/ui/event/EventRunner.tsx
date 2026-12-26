import { useEffect } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { useEdition } from '../../../shared/useEdition';
import { cacheQrImages } from '../../services/eventQr';
import { useDeps } from '../DepsContext';

/** Saves the payment QR pictures for use with no signal: when they change, and when the tablet comes back online. */
export function EventRunner() {
  const deps = useDeps();
  const edition = useEdition();
  const urls = useLiveQuery(async () => (await deps.db.paymentTypes.toArray()).map((t) => t.qrImageUrl ?? '').join('|'), [deps]);
  useEffect(() => {
    if (edition !== 'event' || urls === undefined) return;
    const run = () => void cacheQrImages(deps);
    run();
    window.addEventListener('online', run);
    return () => window.removeEventListener('online', run);
  }, [deps, urls, edition]);
  return null;
}
