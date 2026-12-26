import { useEffect } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { isEdition, onDevice, setEdition } from '../../shared/mode';
import { useDeps } from './DepsContext';

/**
 * A server tablet follows the shop's edition, which arrives with the pulled settings. A device-mode tablet keeps its own
 * stored choice. Nothing is changed while the shop's setting has not been pulled.
 */
export function EditionSync() {
  const deps = useDeps();
  const edition = useLiveQuery(async () => (await deps.db.settings.get('settings'))?.edition ?? null, [deps]);
  useEffect(() => {
    if (!onDevice() && isEdition(edition)) setEdition(edition);
  }, [edition]);
  return null;
}
