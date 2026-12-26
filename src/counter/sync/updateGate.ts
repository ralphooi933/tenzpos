import type { SyncStatus } from './scheduler';

/** Whether installing an update now would risk unsynced data (only an idle, finished sync counts as safe), and a plain-English reason. */
export function updateReadiness(s: Pick<SyncStatus, 'pending' | 'problems' | 'state'>): { safe: boolean; reason: string } {
  const unsynced = s.pending + s.problems;
  if (unsynced > 0) {
    return {
      safe: false,
      reason: `${unsynced} ${unsynced === 1 ? 'record' : 'records'} not synced, sync or export a backup first`,
    };
  }
  if (s.state === 'syncing') return { safe: false, reason: 'A sync is running, wait for it to finish' };
  if (s.state === 'offline' || s.state === 'error' || s.state === 'signin' || s.state === 'suspended') {
    return { safe: false, reason: 'The last sync did not finish, connect and sync first' };
  }
  return { safe: true, reason: 'Everything is synced' };
}
