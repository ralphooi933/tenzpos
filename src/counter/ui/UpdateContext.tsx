import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { APP_VERSION } from '../../shared/appVersion';
import { updateReadiness } from '../sync/updateGate';
import { fetchLatestRelease } from '../update/release';
import { UpdateManager } from '../update/manager';
import type { UpdateStatus, Updater } from '../update/types';
import { createUpdater } from '../update/updater';
import { useSync } from './SyncContext';

const IDLE: UpdateStatus = { state: 'idle', lastCheckedAt: null };

interface UpdateActions {
  checkNow(): Promise<void>;
  /** App tells the manager whether a staff member is signed in; an update applies only while nobody is. */
  setSignedIn(v: boolean): void;
  /** Tells the plugin this bundle booted fine (call once, after the first screen has rendered). */
  notifyReady(): Promise<void>;
}

const StatusContext = createContext<UpdateStatus>(IDLE);
const ActionsContext = createContext<UpdateActions>({
  checkNow: async () => {},
  setSignedIn: () => {},
  notifyReady: async () => {},
});

export function UpdateProvider({ updater, children }: { updater?: Updater | null; children: ReactNode }) {
  const { client, scheduler } = useSync();
  const native = useMemo(() => (updater === undefined ? createUpdater() : updater), [updater]);
  const schedulerRef = useRef(scheduler);
  useEffect(() => {
    schedulerRef.current = scheduler;
  }, [scheduler]);

  const notified = useRef(false);

  const manager = useMemo(
    () =>
      new UpdateManager({
        updater: native,
        fetchLatest: async () => (client ? fetchLatestRelease(client) : null),
        readiness: () => {
          const s = schedulerRef.current?.status;
          // No scheduler means nothing to sync, so nothing can be lost.
          return s ? updateReadiness(s) : { safe: true };
        },
        currentVersion: APP_VERSION,
      }),
    [native, client],
  );

  const [status, setStatus] = useState<UpdateStatus>(manager.status());
  useEffect(() => {
    setStatus(manager.status());
    return manager.subscribe(setStatus);
  }, [manager]);

  // Check after each finished sync (the manager throttles to one real check per 30 minutes).
  useEffect(() => {
    if (!scheduler) return;
    let last = scheduler.status.lastSyncAt;
    return scheduler.subscribe((s) => {
      if (s.state !== 'idle') return;
      if (s.lastSyncAt !== last) {
        last = s.lastSyncAt;
        void manager.onSyncFinished();
      } else {
        void manager.maybeApply();
      }
    });
  }, [scheduler, manager]);

  const actions = useMemo<UpdateActions>(
    () => ({
      checkNow: () => manager.check(true),
      setSignedIn: (v) => manager.setSignedIn(v),
      notifyReady: async () => {
        if (notified.current) return;
        notified.current = true;
        try {
          await native?.notifyReady();
        } catch {
          /* never block the counter */
        }
      },
    }),
    [manager, native],
  );

  return (
    <ActionsContext.Provider value={actions}>
      <StatusContext.Provider value={status}>{children}</StatusContext.Provider>
    </ActionsContext.Provider>
  );
}

export function useUpdateStatus(): UpdateStatus {
  return useContext(StatusContext);
}

export function useUpdateActions(): UpdateActions {
  return useContext(ActionsContext);
}
