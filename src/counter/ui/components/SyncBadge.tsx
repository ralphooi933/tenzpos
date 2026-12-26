import { useLiveQuery } from 'dexie-react-hooks';
import type { SyncState } from '../../sync/scheduler';
import { onDevice } from '../../../shared/mode';
import { useDeps } from '../DepsContext';
import { useSyncStatus } from '../SyncContext';
import { SUSPENDED_TEXT } from '../syncMessages';

/** The badge text; problems come first, then sign-in, offline and pending. */
export function syncBadgeText(state: SyncState | null, pending: number, problems: number): string {
  // Solo mode: nothing leaves the tablet, so the words are about saving.
  if (onDevice()) return problems > 0 ? `${problems} not saved` : pending > 0 ? 'Saving…' : 'All saved';
  if (problems > 0) return `${problems} sync problems`;
  if (state === 'signin') return 'Sign-in needed';
  if (state === 'suspended') return `Subscription lapsed — ${pending} waiting`;
  if (state === 'offline') return `Offline — ${pending} waiting`;
  if (pending > 0) return `${pending} waiting`;
  return 'Synced';
}

function toneFor(state: SyncState | null, pending: number, problems: number): string {
  if (problems > 0) return 'text-danger';
  if (pending > 0 || state === 'signin' || state === 'offline' || state === 'suspended') return 'text-warn';
  return 'text-live';
}

/** What is waiting to sync and what went wrong. Counted live, so it is right with or without a scheduler. */
function useSyncCounts() {
  const deps = useDeps();
  return useLiveQuery(
    async () => ({ pending: await deps.db.outbox.count(), problems: await deps.db.syncProblems.count() }),
    [deps],
  );
}

/** True when sync needs attention: the same condition the badge shows as a problem or pending. */
export function useSyncAttention(): boolean {
  const status = useSyncStatus();
  const counts = useSyncCounts();
  if (!counts) return false;
  const state = status?.state ?? null;
  return counts.problems > 0 || counts.pending > 0 || state === 'signin' || state === 'offline' || state === 'suspended';
}

export function SyncBadge({ onOpen }: { onOpen?: () => void }) {
  const status = useSyncStatus();
  const counts = useSyncCounts();
  if (!counts) return null;
  const text = syncBadgeText(status?.state ?? null, counts.pending, counts.problems);
  const tone = toneFor(status?.state ?? null, counts.pending, counts.problems);
  return (
    <button
      type="button"
      aria-label="Sync status"
      onClick={onOpen}
      className={`inline-flex min-h-12 items-center gap-2 rounded-full border border-line bg-surface px-3 text-[13px] font-semibold hover:bg-raised active:opacity-80 ${tone}`}
    >
      <span aria-hidden="true" className="h-[7px] w-[7px] rounded-full bg-current" />
      {text}
    </button>
  );
}

/** A non-blocking strip on every screen while the shop's subscription is lapsed. Selling goes on. */
export function SuspendedBanner() {
  const status = useSyncStatus();
  if (status?.state !== 'suspended') return null;
  return (
    <div role="status" data-testid="suspended-banner" className="border-b border-warn bg-warn/10 px-6 py-2 text-sm font-semibold text-warn">
      {SUSPENDED_TEXT}
    </div>
  );
}
