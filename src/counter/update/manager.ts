import { decideUpdate } from './decide';
import type { LatestRelease, UpdateDecision, UpdateStatus, Updater } from './types';

export const CHECK_INTERVAL_MS = 30 * 60_000;

export interface UpdateManagerOptions {
  updater: Updater | null;
  fetchLatest: () => Promise<LatestRelease | null>;
  readiness: () => { safe: boolean };
  currentVersion: string;
  now?: () => number;
}

/**
 * Checks for a newer bundle, downloads it and applies it only when nobody is signed in and
 * everything is synced. Inert (status stays idle) when there is no native updater. Never throws:
 * a failure becomes the 'error' status and is retried on the next sync.
 */
export class UpdateManager {
  private readonly updater: Updater | null;
  private readonly fetchLatest: () => Promise<LatestRelease | null>;
  private readonly readiness: () => { safe: boolean };
  private readonly currentVersion: string;
  private readonly now: () => number;
  private readonly listeners = new Set<(s: UpdateStatus) => void>();
  private current: UpdateStatus = { state: 'idle', lastCheckedAt: null };
  private lastCheckedAt: number | null = null;
  private signedIn = false;
  private latest: LatestRelease | null = null;
  private inFlight: Promise<void> | null = null;
  private applying = false;

  constructor(opts: UpdateManagerOptions) {
    this.updater = opts.updater;
    this.fetchLatest = opts.fetchLatest;
    this.readiness = opts.readiness;
    this.currentVersion = opts.currentVersion;
    this.now = opts.now ?? Date.now;
  }

  status(): UpdateStatus {
    return this.current;
  }

  subscribe(fn: (s: UpdateStatus) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  setSignedIn(v: boolean): void {
    this.signedIn = v;
    if (!v) void this.maybeApply();
  }

  async onSyncFinished(): Promise<void> {
    await this.check();
    await this.maybeApply();
  }

  check(force = false): Promise<void> {
    if (!this.updater) return Promise.resolve();
    if (this.inFlight) return this.inFlight;
    if (!force && this.lastCheckedAt !== null && this.now() - this.lastCheckedAt < CHECK_INTERVAL_MS) return Promise.resolve();
    const run = this.run().finally(() => {
      this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  async maybeApply(): Promise<void> {
    const updater = this.updater;
    if (!updater || this.applying) return;
    this.applying = true;
    try {
      const d = await this.decide(updater);
      // Sign-in or readiness may have changed during the awaits above: look again right before applying.
      if (d.kind === 'apply' && this.canApply()) {
        // The release may have been withdrawn since the last check: ask again, and apply only if
        // the same version is still the latest. Offline (a failed fetch) means wait for next time.
        let fresh: LatestRelease | null;
        try {
          fresh = await this.fetchLatest();
        } catch {
          return;
        }
        const again = decideUpdate({
          currentVersion: this.currentVersion,
          nativeBuild: await updater.nativeBuild(),
          latest: fresh,
          downloaded: await updater.downloaded(),
          signedIn: this.signedIn,
          safe: this.readiness().safe,
        });
        this.latest = fresh;
        if (again.kind === 'none' && this.lastCheckedAt !== null) this.setStatus({ state: 'up-to-date', lastCheckedAt: this.lastCheckedAt });
        if (again.kind === 'apply' && again.version === d.version && this.canApply()) await updater.apply(again.bundleId);
      }
    } catch {
      this.setStatus({ state: 'error', lastCheckedAt: this.lastCheckedAt });
    } finally {
      this.applying = false;
    }
  }

  private canApply(): boolean {
    return !this.signedIn && this.readiness().safe;
  }

  private async decide(updater: Updater): Promise<UpdateDecision> {
    return decideUpdate({
      currentVersion: this.currentVersion,
      nativeBuild: await updater.nativeBuild(),
      latest: this.latest,
      downloaded: await updater.downloaded(),
      signedIn: this.signedIn,
      safe: this.readiness().safe,
    });
  }

  private async run(): Promise<void> {
    const updater = this.updater!;
    this.setStatus({ state: 'checking', lastCheckedAt: this.lastCheckedAt });
    try {
      this.latest = await this.fetchLatest();
      const at = this.now();
      let d = await this.decide(updater);
      if (d.kind === 'download') {
        this.setStatus({ state: 'downloading', version: d.release.version, lastCheckedAt: at });
        await updater.download(d.release);
        d = await this.decide(updater);
      }
      // Throttle only after a whole successful run, so a failed download retries on the next sync.
      this.lastCheckedAt = at;
      switch (d.kind) {
        case 'none':
          this.setStatus({ state: 'up-to-date', lastCheckedAt: at });
          break;
        case 'native-needed':
          this.setStatus({ state: 'native-needed', version: d.version, apkUrl: d.apkUrl, lastCheckedAt: at });
          break;
        case 'ready':
        case 'apply':
          this.setStatus({ state: 'ready', version: d.version, lastCheckedAt: at });
          break;
        case 'download':
          // The download did not register as the latest bundle; try again on the next sync.
          this.setStatus({ state: 'error', lastCheckedAt: at });
          break;
      }
    } catch {
      this.setStatus({ state: 'error', lastCheckedAt: this.lastCheckedAt });
    }
  }

  private setStatus(s: UpdateStatus): void {
    this.current = s;
    for (const fn of [...this.listeners]) fn(s);
  }
}
