import type { Deps } from '../services/deps';
import { pullChanges } from './pull';
import { pushOutbox } from './push';
import { resyncAfterUpdate } from './versionSkew';
import { AuthSyncError, isNetworkFailure, SuspendedSyncError, type SyncTransport } from './transport';

/** 'suspended': the shop's subscription lapsed (HTTP 402); actions stay queued and sync keeps retrying. */
export type SyncState = 'idle' | 'syncing' | 'offline' | 'signin' | 'error' | 'suspended';

export interface SyncStatus {
  state: SyncState;
  /** Outbox rows still to push. */
  pending: number;
  /** Rows the server rejected (syncProblems). */
  problems: number;
  lastSyncAt: string | null;
}

/** The timer functions the scheduler uses; tests pass a controllable pair. */
export interface SchedulerTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface SyncSchedulerOptions {
  baseDelayMs?: number;
  maxDelayMs?: number;
  intervalMs?: number;
  timers?: SchedulerTimers;
  /** This build's version: sent with sync_report, and a change since the last run triggers one resync. */
  appVersion?: string;
  /** The server is on this device (Solo mode): the network is never looked at. */
  local?: boolean;
}

export const KICK_DEBOUNCE_MS = 500;

const realTimers: SchedulerTimers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (h) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>),
};

/** The scheduler was stopped while this run was in flight: drop whatever comes back. */
class SyncStoppedError extends Error {
  constructor() {
    super('sync stopped');
    this.name = 'SyncStoppedError';
  }
}

const browserOffline = (): boolean => typeof navigator !== 'undefined' && navigator.onLine === false;

/**
 * Runs sync (push, then pull) one run at a time. A kick runs it soon (debounced); a kick during a
 * run queues exactly one more. A transient failure backs off from baseDelayMs, doubling to
 * maxDelayMs, and success resets it; an auth failure waits for resume() (after bindDevice).
 * A run never rejects: every failure becomes a status.
 */
export class SyncScheduler {
  status: SyncStatus = { state: 'idle', pending: 0, problems: 0, lastSyncAt: null };

  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly intervalMs: number;
  private readonly timers: SchedulerTimers;
  private readonly appVersion: string | undefined;
  private readonly local: boolean;
  private readonly listeners = new Set<(s: SyncStatus) => void>();
  private timer: unknown = null;
  private running: Promise<void> | null = null;
  private again = false;
  private started = false;
  /** The current backoff delay; 0 when the last run did not fail. */
  private backoff = 0;
  /** How many exclusive() calls hold the scheduler; no run starts while above 0. */
  private holds = 0;
  /** Bumped by stop(); a run from an older generation may not call or apply anything more. */
  private generation = 0;

  constructor(
    private readonly deps: Deps,
    private readonly transport: SyncTransport,
    opts: SyncSchedulerOptions = {},
  ) {
    this.baseDelayMs = opts.baseDelayMs ?? 5_000;
    this.maxDelayMs = opts.maxDelayMs ?? 300_000;
    this.intervalMs = opts.intervalMs ?? 60_000;
    this.timers = opts.timers ?? realTimers;
    this.appVersion = opts.appVersion;
    this.local = opts.local === true;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    if (typeof window !== 'undefined' && !this.local) {
      window.addEventListener('online', this.onOnline);
      window.addEventListener('offline', this.onOffline);
    }
    void this.loadLastSync();
    this.kick();
  }

  /** Stops timers and listeners. A run in flight applies nothing more; await settled() for it to end. */
  stop(): void {
    this.started = false;
    this.generation++;
    this.again = false;
    this.clearTimer();
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.onOnline);
      window.removeEventListener('offline', this.onOffline);
    }
  }

  /** Run soon. Ignored while signed out, and while backing off (the retry is already set). */
  kick(): void {
    if (!this.started || this.status.state === 'signin' || this.holds > 0) return;
    if (this.running) {
      this.again = true;
      return;
    }
    if (this.backoff > 0) return;
    this.setTimer(KICK_DEBOUNCE_MS);
  }

  /** "Sync now": drops any backoff and kicks. */
  syncNow(): void {
    this.backoff = 0;
    this.kick();
  }

  /** After a successful bindDevice: leave the sign-in state and sync. */
  resume(): void {
    if (this.status.state === 'signin') this.set({ state: 'idle' });
    this.syncNow();
  }

  /** True while an exclusive() call holds the scheduler. */
  get paused(): boolean {
    return this.holds > 0;
  }

  /**
   * Runs fn with no sync run alongside: waits for the current run, holds off timers and kicks
   * while fn runs, then kicks again. For fullResync and bindDevice, which must not interleave
   * with a push or pull.
   */
  async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    this.holds++;
    this.again = false;
    this.clearTimer();
    try {
      await this.settled();
      this.clearTimer(); // the run that just finished may have set its next timer
      return await fn();
    } finally {
      this.holds--;
      if (this.holds === 0) {
        this.backoff = 0;
        this.kick();
      }
    }
  }

  subscribe(fn: (s: SyncStatus) => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  /** Resolves when no run is in flight (for tests and callers that need the result). */
  async settled(): Promise<void> {
    while (this.running) await this.running;
  }

  private readonly onOnline = (): void => {
    this.backoff = 0;
    if (this.status.state === 'offline') this.set({ state: 'idle' });
    this.kick();
  };

  private readonly onOffline = (): void => {
    if (!this.running && this.status.state !== 'signin') this.set({ state: 'offline' });
  };

  private set(patch: Partial<SyncStatus>): void {
    this.status = { ...this.status, ...patch };
    for (const fn of this.listeners) fn(this.status);
  }

  private clearTimer(): void {
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = null;
  }

  private setTimer(ms: number): void {
    this.clearTimer();
    if (this.holds > 0) return; // exclusive() kicks when it lets go
    this.timer = this.timers.setTimeout(() => {
      this.timer = null;
      this.startRun();
    }, ms);
  }

  private startRun(): void {
    if (!this.started || this.running || this.holds > 0) return;
    this.running = this.run()
      .catch(() => this.fail(null)) // run() handles its own failures; this is only a safety net
      .finally(() => {
        this.running = null;
        if (this.again) {
          this.again = false;
          this.kick();
        }
      });
  }

  private async run(): Promise<void> {
    if (!this.local && browserOffline()) {
      this.retryLater('offline');
      return;
    }
    this.set({ state: 'syncing' });
    let lastError: unknown = null;
    const generation = this.generation;
    const live = (): void => {
      if (generation !== this.generation) throw new SyncStoppedError();
    };
    // Remember the transport's last error (pushOutbox reports 'transient' without it), and once
    // stopped, refuse further calls and drop responses still on their way, so nothing is applied.
    const transport: SyncTransport = {
      rpc: async (name, args) => {
        try {
          live();
          const result = await this.transport.rpc(name, args);
          live();
          return result;
        } catch (e) {
          lastError = e;
          throw e;
        }
      },
    };
    try {
      const deviceId = (await this.deps.db.settings.get('settings'))?.deviceId ?? '';
      const pushed = await pushOutbox(this.deps, transport, deviceId);
      if (lastError instanceof SyncStoppedError) return;
      if (pushed.stoppedBy === 'auth') this.toSignin();
      else if (pushed.stoppedBy === 'transient') this.fail(lastError);
      else {
        await pullChanges(this.deps, transport);
        if (this.appVersion) await resyncAfterUpdate(this.deps, transport, this.appVersion);
        const lastSyncAt = this.deps.now().toISOString();
        await this.deps.db.meta.put({ key: 'lastSyncAt', value: lastSyncAt });
        this.backoff = 0;
        this.set({ state: 'idle', lastSyncAt });
        if (this.started) this.setTimer(this.intervalMs);
        await this.report(transport);
      }
    } catch (e) {
      if (e instanceof SyncStoppedError) return;
      if (e instanceof AuthSyncError) this.toSignin();
      else this.fail(e);
    }
    await this.refreshCounts();
  }

  private toSignin(): void {
    this.backoff = 0;
    this.again = false;
    this.clearTimer();
    this.set({ state: 'signin' });
  }

  private fail(e: unknown): void {
    this.retryLater(e instanceof SuspendedSyncError ? 'suspended' : isNetworkFailure(e) ? 'offline' : 'error');
  }

  private retryLater(state: 'offline' | 'error' | 'suspended'): void {
    this.backoff = this.backoff === 0 ? this.baseDelayMs : Math.min(this.backoff * 2, this.maxDelayMs);
    this.set({ state });
    if (this.started) this.setTimer(this.backoff);
  }

  /**
   * Tells the server this tablet just synced and what is still waiting, so the back office can show
   * "Last synced". Best effort: any failure is dropped and never changes the sync state.
   */
  private async report(transport: SyncTransport): Promise<void> {
    try {
      const [pending, problems] = await Promise.all([this.deps.db.outbox.count(), this.deps.db.syncProblems.count()]);
      await transport.rpc('sync_report', {
        p: { pending, problems, ...(this.appVersion ? { app_version: this.appVersion } : {}) },
      });
    } catch {
      // Informational only.
    }
  }

  private async refreshCounts(): Promise<void> {
    try {
      const [pending, problems] = await Promise.all([this.deps.db.outbox.count(), this.deps.db.syncProblems.count()]);
      this.set({ pending, problems });
    } catch {
      // Counts are informational; a failed read leaves the last ones.
    }
  }

  private async loadLastSync(): Promise<void> {
    try {
      const v = (await this.deps.db.meta.get('lastSyncAt'))?.value;
      if (typeof v === 'string' && this.status.lastSyncAt === null) this.set({ lastSyncAt: v });
      await this.refreshCounts();
    } catch {
      // Informational only.
    }
  }
}
