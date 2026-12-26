import { useLiveQuery } from 'dexie-react-hooks';
import { updateReadiness } from '../../sync/updateGate';
import { useDeps } from '../DepsContext';
import { useSyncStatus } from '../SyncContext';

/** "Safe to update" or why not, from the live outbox and sync-problem counts. Shown next to Export backup. */
export function UpdateReadiness() {
  const deps = useDeps();
  const status = useSyncStatus();
  const counts = useLiveQuery(
    async () => {
      const [pending, problems] = await Promise.all([deps.db.outbox.count(), deps.db.syncProblems.count()]);
      return { pending, problems };
    },
    [deps],
  );
  // Until the first count arrives, say nothing rather than a wrong "safe".
  if (!counts) return null;
  const readiness = updateReadiness({ ...counts, state: status?.state ?? 'idle' });
  return (
    <p className="text-lg">
      <span className="font-semibold">Update readiness: </span>
      <span data-testid="update-readiness" className={readiness.safe ? 'text-success' : 'text-danger'}>
        {readiness.safe ? 'Safe to update' : readiness.reason}
      </span>
    </p>
  );
}
