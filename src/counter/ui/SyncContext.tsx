import { createContext, Fragment, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Deps } from '../services/deps';
import { bindDevice, fullResync, signOutDevice, type BindCredentials, type SyncConfig } from '../sync/pull';
import { APP_VERSION } from '../../shared/appVersion';
import { startNativeShell } from '../native/platform';
import { SyncScheduler, type SyncStatus } from '../sync/scheduler';
import { AuthSyncError, createSupabaseTransport, type SyncTransport } from '../sync/transport';
import { useDeps } from './DepsContext';

/** What the app syncs with: nothing until the device is bound. */
export interface SyncRuntime {
  config: SyncConfig | null;
  client: SupabaseClient | null;
  transport: SyncTransport | null;
  scheduler: SyncScheduler | null;
}

export const NO_SYNC: SyncRuntime = { config: null, client: null, transport: null, scheduler: null };

interface SyncContextValue extends SyncRuntime {
  bind(creds: BindCredentials): Promise<{ deviceId: string; shopChanged?: boolean }>;
  signOut(): Promise<void>;
  /** fullResync, with the scheduler held off while it runs. */
  resync(): Promise<void>;
}

const unbound = (): Promise<never> => Promise.reject(new Error('Sync is not available'));
const SyncContext = createContext<SyncContextValue>({ ...NO_SYNC, bind: unbound, signOut: unbound, resync: unbound });

/** A kitchen display's link to the server: calls only, nothing is synced. */
export function kitchenRuntime(config: SyncConfig, client: SupabaseClient): SyncRuntime {
  return { config, client, transport: createSupabaseTransport(client), scheduler: null };
}

/** A scheduler on the given client, started. */
export function startSync(deps: Deps, config: SyncConfig, client: SupabaseClient): SyncRuntime {
  const transport = createSupabaseTransport(client);
  const scheduler = new SyncScheduler(deps, transport, { appVersion: APP_VERSION });
  scheduler.start();
  return { config, client, transport, scheduler };
}

/** Solo mode: the server is the database on this tablet, so sync runs at once and never waits for a network. */
export function localRuntime(deps: Deps, transport: SyncTransport): SyncRuntime {
  const scheduler = new SyncScheduler(deps, transport, {
    appVersion: APP_VERSION, local: true, baseDelayMs: 1_000, maxDelayMs: 30_000, intervalMs: 20_000,
  });
  scheduler.start();
  return { config: null, client: null, transport, scheduler };
}

export function SyncProvider({
  initial = NO_SYNC,
  makeClient,
  children,
}: {
  initial?: SyncRuntime;
  makeClient: (url: string, anonKey: string) => SupabaseClient;
  children: ReactNode;
}) {
  const deps = useDeps();
  const [runtime, setRuntime] = useState<SyncRuntime>(initial);
  // Bumped when the tablet is bound to another shop: the whole app below remounts, so no screen, cache, unlocked
  // cashier or in-flight query of the old shop survives.
  const [epoch, setEpoch] = useState(0);

  // The provider owns the scheduler's lifetime: started while it is current, stopped on unmount
  // or replacement. start() and stop() are idempotent, so StrictMode's double effect is harmless.
  useEffect(() => {
    const scheduler = runtime.scheduler;
    scheduler?.start();
    return () => scheduler?.stop();
  }, [runtime.scheduler]);

  // Resume from the background syncs whatever scheduler is current: one bound after start-up, or
  // replaced by a bind to another server, is picked up through the ref. (The scheduler handles the
  // browser's online event itself.) The shell is started once, for the provider's lifetime.
  const current = useRef(runtime);
  useEffect(() => {
    current.current = runtime;
  }, [runtime]);
  useEffect(() => startNativeShell({ onForeground: () => current.current.scheduler?.syncNow() }), []);

  const bind = useCallback(
    async (creds: BindCredentials) => {
      // runtime.config is what the client was built with; it stays after a sign-out, so binding
      // the same server again reuses the client (two auth clients on one storage key fight).
      const same = runtime.client !== null && runtime.config?.url === creds.url && runtime.config.anonKey === creds.anonKey;
      const client = same ? runtime.client! : makeClient(creds.url, creds.anonKey);
      const transport = same && runtime.transport ? runtime.transport : createSupabaseTransport(client);
      const run = () => bindDevice(deps, client, creds, transport);
      let result: Awaited<ReturnType<typeof bindDevice>>;
      if (same && runtime.scheduler) {
        // No run may push the old device's actions under the new sign-in before bindDevice checks them.
        result = await runtime.scheduler.exclusive(run);
        if (result.kitchen) {
          // A kitchen display pushes and pulls nothing.
          runtime.scheduler.stop();
          setRuntime({ ...runtime, scheduler: null });
          return result;
        }
        runtime.scheduler.resume();
        if (result.shopChanged) setEpoch((n) => n + 1);
        return result;
      }
      // Another server: the old scheduler stops, and its run in flight ends (applying nothing more)
      // before anything is signed in. It starts again only if binding fails.
      runtime.scheduler?.stop();
      await runtime.scheduler?.settled();
      try {
        result = await run();
      } catch (e) {
        runtime.scheduler?.start();
        throw e;
      }
      const config = { url: creds.url, anonKey: creds.anonKey };
      const scheduler = result.kitchen ? null : new SyncScheduler(deps, transport, { appVersion: APP_VERSION });
      setRuntime({ config, client, transport, scheduler });
      if (result.shopChanged) setEpoch((n) => n + 1);
      return result;
    },
    [deps, makeClient, runtime],
  );

  const signOut = useCallback(async () => {
    if (!runtime.client) throw new AuthSyncError('signed_out');
    await signOutDevice(deps, runtime.client, runtime.scheduler ?? undefined);
    // Keep the client and its config: a later bind to the same server reuses them.
    setRuntime({ ...runtime, scheduler: null });
  }, [deps, runtime]);

  const resync = useCallback(async () => {
    const { transport, scheduler } = runtime;
    // Signed out (or never bound): the server would refuse every call, so say what to do.
    if (!transport || !scheduler) throw new AuthSyncError('signed_out');
    await scheduler.exclusive(() => fullResync(deps, transport));
  }, [deps, runtime]);

  const value = useMemo(() => ({ ...runtime, bind, signOut, resync }), [runtime, bind, signOut, resync]);
  return <SyncContext.Provider value={value}>
      <Fragment key={epoch}>{children}</Fragment>
    </SyncContext.Provider>;
}

export function useSync(): SyncContextValue {
  return useContext(SyncContext);
}

/** The scheduler's status, live; null while the device has no scheduler. */
export function useSyncStatus(): SyncStatus | null {
  const { scheduler } = useSync();
  const [status, setStatus] = useState<SyncStatus | null>(scheduler?.status ?? null);
  useEffect(() => {
    setStatus(scheduler?.status ?? null);
    return scheduler?.subscribe(setStatus);
  }, [scheduler]);
  return status;
}
