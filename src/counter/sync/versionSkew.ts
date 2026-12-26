import type { Deps } from '../services/deps';
import { fullResync } from './pull';
import type { SyncTransport } from './transport';

const KEY = 'syncedAppVersion';

/**
 * After an app update the catalog on the tablet may predate what the new build expects, so the
 * first sync on a new version runs one full resync. A first install only records the version;
 * with rows still in the outbox or in syncProblems the resync waits (a full resync would replace local data they point at) and the stored
 * version stays, so the next run tries again. A failed resync throws and keeps the old version.
 */
export async function resyncAfterUpdate(
  deps: Deps,
  transport: SyncTransport,
  appVersion: string,
): Promise<'recorded' | 'current' | 'deferred' | 'resynced'> {
  const stored = (await deps.db.meta.get(KEY))?.value;
  if (typeof stored !== 'string') {
    await deps.db.meta.put({ key: KEY, value: appVersion });
    return 'recorded';
  }
  if (stored === appVersion) return 'current';
  if ((await deps.db.outbox.count()) + (await deps.db.syncProblems.count()) > 0) return 'deferred';
  await fullResync(deps, transport);
  await deps.db.meta.put({ key: KEY, value: appVersion });
  return 'resynced';
}
