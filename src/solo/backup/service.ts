// The backup on a tablet: what is set up, when to run, running it, and what to say about it.
// Nothing here ever stops the counter: it waits while a sale is going on, and the sync is held only while the data is read.
import type { PGlite } from '@electric-sql/pglite';
import type { Deps } from '../../counter/services/deps';
import type { SyncScheduler } from '../../counter/sync/scheduler';
import { APP_VERSION } from '../../shared/appVersion';
import { isSelling } from '../../shared/selling';
import { DriveClient, DriveError, type DriveOptions } from './drive';
import { BackupError, fromB64, importKey, newKey, openKey, PBKDF2_ITERATIONS, toB64, writeBackup, type BackupKey, type KeyInfo } from './format';
import type { BackupPlatform } from './platform';
import { SaidError } from './webStore';
import { ahead, dueReason, prune, type Stored } from './rules';
import { pack, shopInfo, takeSnapshot, type ShopInfo } from './snapshot';

export type Method = 'drive' | 'file';

export interface BackupState {
  /** When backup first became the owner's job. */
  since: string;
  method: Method | null;
  key: KeyInfo | null;
  hint: string;
  lastGoodAt: string | null;
  lastSnapshotAt: string | null;
  lastAttemptAt: string | null;
  /** In plain words; null after a success. */
  lastError: string | null;
  /**
   * Which line of backups this shop writes. A restore starts a new one, and old copies are thrown away only within the line:
   * what was backed up before the restore (or by another device) stays.
   */
  line: string;
  /** A restore left older backups that are being kept until the owner says otherwise. */
  keptOlder: boolean;
  /** Older-line copies the owner has said may be tidied like the rest. */
  released: string[];
  /** A backup is dated later than this device's clock says it is now. */
  dateWrong: boolean;
  /** The Google account the owner chose. Backups go to no other until the owner chooses again. */
  account: string | null;
}

export const STATE_KEY = 'soloBackup';

export const emptyState = (since: string): BackupState => ({
  since, method: null, key: null, hint: '', lastGoodAt: null, lastSnapshotAt: null, lastAttemptAt: null, lastError: null,
  line: '', keptOlder: false, released: [], dateWrong: false, account: null,
});

export async function loadState(deps: Deps): Promise<BackupState> {
  const saved = (await deps.db.meta.get(STATE_KEY))?.value as Partial<BackupState> | undefined;
  return { ...emptyState(deps.now().toISOString()), ...saved };
}

export type Activity = null | 'waiting' | 'working';

export interface ServiceOptions {
  iterations?: number;
  drive?: DriveOptions;
  pause?: () => Promise<void>;
}

/** Android's secure store holds the key with its salt, so a key from an older password is never used. */
export const vaultEntry = (salt: string, raw: Uint8Array): string => JSON.stringify({ salt, key: toB64(raw) });

export const fileName = (info: Pick<ShopInfo, 'shopName' | 'shopId'>, at: Date, line = ''): string => {
  const p = (n: number) => String(n).padStart(2, '0');
  const slug = Array.from(info.shopName.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '')).slice(0, 30).join('') || 'shop';
  return `TenzPOS-${slug}-${info.shopId.slice(0, 8)}-${at.getFullYear()}${p(at.getMonth() + 1)}${p(at.getDate())}-${p(at.getHours())}${p(at.getMinutes())}${line ? `-L${line}` : ''}.tenzpos`;
};

/** The line in a file's name (Android may add " (1)" to a second file of one name). */
export const lineOf = (name: string): string => /-L([0-9a-f]{8})(?: \(\d+\))?\.tenzpos$/.exec(name)?.[1] ?? '';

export class BackupService {
  private key: BackupKey | null = null;
  private running: Promise<boolean> | null = null;
  private listeners = new Set<() => void>();
  private lastTouch: number;
  private stopTimers: (() => void) | null = null;
  activity: Activity = null;
  /** A backup is due, but Google Drive must be opened with a tap first. */
  tapNeeded = false;
  scheduler: SyncScheduler | null = null;

  constructor(
    readonly deps: Deps,
    readonly server: PGlite,
    readonly platform: BackupPlatform,
    private readonly opts: ServiceOptions = {},
  ) {
    this.lastTouch = deps.now().getTime();
  }

  get drive(): DriveClient | null {
    return this.platform.google ? new DriveClient(this.platform.google, this.opts.drive) : null;
  }

  /** True when a backup can run without asking for the password. */
  get unlocked(): boolean {
    return this.key !== null;
  }

  state(): Promise<BackupState> {
    return loadState(this.deps);
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  private changed(): void {
    for (const fn of this.listeners) fn();
  }

  private async save(patch: Partial<BackupState>): Promise<BackupState> {
    const next = await this.deps.db.transaction('rw', this.deps.db.meta, async () => {
      const s = { ...(await loadState(this.deps)), ...patch };
      await this.deps.db.meta.put({ key: STATE_KEY, value: s });
      return s;
    });
    this.changed();
    return next;
  }

  /** Reads what is set up and, when the tablet kept it, the key. */
  async load(): Promise<void> {
    await this.platform.files.folder?.load().catch((e: unknown) => console.warn(e));
    const state = await this.save({});
    if (!state.key) return;
    try {
      const kept = await this.platform.vault.key?.();
      if (kept?.salt === state.key.salt) this.key = { info: state.key, key: kept.key };
      const entry = JSON.parse((await this.platform.vault.get()) ?? 'null') as { salt: string; key: string } | null;
      if (entry && entry.salt === state.key.salt) this.key = { info: state.key, key: await importKey(fromB64(entry.key)) };
    } catch {
      // The secure store lost it: the password is asked for again.
    }
    this.changed();
  }

  /** Where backups go. Choosing Google Drive connects the account first. */
  async setMethod(method: Method): Promise<void> {
    if (method === 'drive') {
      if (!this.platform.google) throw new DriveError('other');
      await this.platform.google.get(true);
      return void (await this.save({ method, lastError: null, account: await this.drive!.account() }));
    }
    await this.save({ method, lastError: null });
  }

  /** A folder on this computer: chosen now, and backups go there from then on. False when the window was closed. */
  async chooseFolder(): Promise<boolean> {
    if (!(await this.platform.files.folder?.choose())) return false;
    await this.save({ method: 'file', lastError: null });
    return true;
  }

  /** The browser was closed since: a tap lets it write to the same folder again, and what is due is saved at once. */
  async allowFolder(): Promise<boolean> {
    const ok = (await this.platform.files.folder?.allow()) === true;
    this.changed();
    if (ok) void this.tick().catch((e: unknown) => console.warn(e));
    return ok;
  }

  /** The tap: Google's window when it is needed, then the backup. */
  async openDrive(): Promise<boolean> {
    try {
      await this.platform.google?.get(true);
    } catch (e) {
      await this.save({ lastError: e instanceof Error ? e.message : String(e) });
      return false;
    }
    return this.backupNow();
  }

  private async keep(k: BackupKey & { raw: Uint8Array }): Promise<void> {
    await this.platform.vault.set(vaultEntry(k.info.salt, k.raw));
    k.raw.fill(0);
    this.key = { info: k.info, key: k.key };
  }

  /** A new backup password. The password itself is never written anywhere. */
  async setPassword(password: string, hint: string): Promise<void> {
    const k = await newKey(password, this.opts.iterations ?? PBKDF2_ITERATIONS);
    await this.keep(k);
    await this.save({ key: k.info, hint: hint.trim(), lastError: null });
  }

  /** The same password again, after a restart on a device that cannot keep the key. */
  async unlock(password: string): Promise<void> {
    const state = await this.state();
    if (!state.key) throw new BackupError('wrong-password');
    await this.keep(await openKey(password, state.key));
    this.changed();
  }

  private async free(): Promise<void> {
    while (isSelling()) {
      this.setActivity('waiting');
      await (this.opts.pause?.() ?? new Promise((r) => setTimeout(r, 1000)));
    }
    this.setActivity('working');
  }

  private setActivity(a: Activity): void {
    if (this.activity === a) return;
    this.activity = a;
    this.changed();
  }

  /** The shop as one encrypted file. */
  private async make(): Promise<{ bytes: Uint8Array<ArrayBuffer>; name: string; info: ShopInfo; createdAt: string; snapshotAt: string; line: string }> {
    const key = this.key;
    if (!key) throw new Error('Type your backup password to turn backup on again.');
    await this.free();
    const at = this.deps.now();
    const read = async () => ({ info: await shopInfo(this.server), parts: await takeSnapshot(this.deps.db, this.server) });
    const { info, parts } = this.scheduler ? await this.scheduler.exclusive(read) : await read();
    await this.free();
    const state = await this.state();
    const bytes = await writeBackup(key, {
      appVersion: APP_VERSION, createdAt: at.toISOString(), dbVersion: parts.counter.dbVersion, hint: state.hint, ...info,
    }, await pack(parts));
    const createdAt = at.toISOString();
    return { bytes, name: fileName(info, at, state.line), info, createdAt, snapshotAt: createdAt, line: state.line };
  }

  /**
   * Makes a backup and stores it where the owner chose. True when it is safely stored; never throws. `tidy: false` removes no
   * older copy (the one made just before a restore).
   */
  backupNow({ tidy = true } = {}): Promise<boolean> {
    this.running ??= this.run(tidy).finally(() => {
      this.running = null;
      this.setActivity(null);
      this.changed();
    });
    return this.running;
  }

  private async run(tidy: boolean): Promise<boolean> {
    const state = await this.state();
    if (!state.method) return false;
    await this.save({ lastAttemptAt: this.deps.now().toISOString() });
    try {
      const file = await this.make();
      await this.free();
      const lastWasAhead = ahead(state.lastGoodAt, this.deps.now());
      const foundAhead = state.method === 'drive' ? await this.toDrive(file, tidy) : await this.toDownloads(file, tidy);
      const dateWrong = foundAhead || lastWasAhead;
      await this.save({ lastGoodAt: file.createdAt, lastSnapshotAt: file.snapshotAt, lastError: null, dateWrong });
      this.tapNeeded = false;
      return true;
    } catch (e) {
      console.error(e);
      const said = e instanceof DriveError || (e instanceof Error && e.message.startsWith('Type your')) || e instanceof NoAutoSave || e instanceof SaidError;
      await this.save({ lastError: said ? (e as Error).message : 'The backup did not work. Tap Back up now to try again. If the tablet is full, delete some photos or apps first.' });
      return false;
    }
  }

  /** This shop's copies where backups go. Another shop may use the same Google account or the same folder. */
  private async copies(method: Method, shopId: string): Promise<(Stored & { line: string; name: string })[]> {
    if (method === 'drive') {
      const drive = this.drive;
      if (!drive) throw new DriveError('other', 'not in this build');
      return (await drive.list())
        .filter((f) => f.shopId === shopId)
        .map((f) => ({ id: f.id, name: f.name, createdAt: f.createdAt, good: f.size > 0, line: f.line }));
    }
    const tag = `-${shopId.slice(0, 8)}-`;
    return (await this.platform.files.list()).filter((f) => f.name.includes(tag)).map((f) => ({ ...f, line: lineOf(f.name) }));
  }

  /**
   * Throws old copies of this line away. Returns true when a stored copy is dated later than now, and then nothing is removed.
   * Tidying must never turn a good backup into a failed one.
   */
  private async tidy(method: Method, shopId: string, justMade: (f: Stored & { name: string }) => boolean, remove: (id: string) => Promise<void>): Promise<boolean> {
    try {
      const all = await this.copies(method, shopId);
      const now = this.deps.now();
      if (all.some((f) => !justMade(f) && ahead(f.createdAt, now))) return true;
      const { line, released } = await this.state();
      const mine = all.filter((f) => f.line === line || released.includes(f.id));
      for (const old of prune(mine, { now, justMade })) await remove(old.id);
    } catch (e) {
      console.warn('Old backups were not tidied', e);
    }
    return false;
  }

  /** Signing in to Google needs no owner PIN, so whose Drive it is gets checked every time. */
  private async sameAccount(drive: DriveClient): Promise<void> {
    const [{ account }, now] = [await this.state(), await drive.account()];
    if (account === null) return void (await this.save({ account: now }));
    if (now === account) return;
    await drive.tokens.invalidate(await drive.tokens.get(false));
    throw new SaidError('That is another Google account, so nothing was saved there. Tap Back up now and sign in with the account you chose. To change it, open Settings, Backup and choose Google Drive again.');
  }

  private async toDrive(file: Awaited<ReturnType<BackupService['make']>>, tidy: boolean): Promise<boolean> {
    const drive = this.drive;
    if (!drive) throw new DriveError('other', 'not in this build');
    await this.sameAccount(drive);
    const meta = { name: file.name, shopId: file.info.shopId, shopName: file.info.shopName, createdAt: file.createdAt, line: file.line };
    const made = await drive.upload(file.bytes, meta, () => this.free());
    return tidy ? this.tidy('drive', file.info.shopId, (f) => f.id === made.id, (id) => drive.trash(id)) : false;
  }

  private async toDownloads(file: Awaited<ReturnType<BackupService['make']>>, tidy: boolean): Promise<boolean> {
    const files = this.platform.files;
    if (!files.canAutoSave) throw new NoAutoSave();
    await files.save(file.name, file.bytes);
    return tidy ? this.tidy('file', file.info.shopId, (f) => f.name === file.name, (id) => files.remove(id)) : false;
  }

  /** The owner's word that the backups kept from before a restore may be thinned like the others. */
  async releaseOlder(): Promise<void> {
    const state = await this.state();
    if (!state.method) return;
    const { shopId } = await shopInfo(this.server);
    const older = (await this.copies(state.method, shopId)).filter((f) => f.line !== state.line).map((f) => f.id);
    await this.save({ released: [...new Set([...state.released, ...older])], keptOlder: false });
  }

  /**
   * Makes a copy and hands it to another app. Android does not say whether it was really saved there, so the screen asks, and
   * confirmShared() records it.
   */
  async shareCopy(): Promise<{ createdAt: string }> {
    try {
      const file = await this.make();
      await this.platform.files.share(file.name, file.bytes);
      return { createdAt: file.createdAt };
    } finally {
      this.setActivity(null);
    }
  }

  async confirmShared(copy: { createdAt: string }): Promise<void> {
    await this.save({ lastGoodAt: copy.createdAt, lastSnapshotAt: copy.createdAt, lastError: null });
  }

  /** Runs a backup if one is due. */
  async tick(): Promise<void> {
    // A date set back would otherwise look like a tablet that was just touched.
    if (this.deps.now().getTime() < this.lastTouch) this.lastTouch = this.deps.now().getTime();
    if (this.running || !this.key) return;
    const state = await this.state();
    if (!state.method || (state.method === 'file' && !this.platform.files.canAutoSave)) return;
    const closed = (await this.deps.db.shifts.toArray()).reduce((m, s) => (s.closedAt && s.closedAt > m ? s.closedAt : m), '');
    const due = dueReason({
      now: this.deps.now(),
      lastSnapshotAt: state.lastSnapshotAt,
      lastAttemptAt: state.lastAttemptAt,
      failed: state.lastError !== null,
      lastShiftClosedAt: closed || null,
      idleMs: this.deps.now().getTime() - this.lastTouch,
      selling: isSelling(),
    });
    if (!due) return;
    if (state.method === 'drive' && this.platform.google?.ready === false) {
      // Only a tap may open Google's window, so the screens ask for one.
      if (!this.tapNeeded) {
        this.tapNeeded = true;
        this.changed();
      }
      return;
    }
    await this.backupNow();
  }

  /** Watches the tablet: looks for due work every half minute. No background job: only while the app is open. */
  start(every = 30_000): void {
    if (this.stopTimers) return;
    const touch = () => void (this.lastTouch = this.deps.now().getTime());
    const run = () => void this.tick().catch((e: unknown) => console.warn(e));
    window.addEventListener('pointerdown', touch);
    window.addEventListener('keydown', touch);
    const timer = setInterval(run, every);
    this.stopTimers = () => {
      window.removeEventListener('pointerdown', touch);
      window.removeEventListener('keydown', touch);
      clearInterval(timer);
    };
    void this.load().then(run, (e: unknown) => console.warn(e));
  }

  stop(): void {
    this.stopTimers?.();
    this.stopTimers = null;
  }
}

class NoAutoSave extends Error {
  constructor() {
    super('This device cannot save by itself. Tap Send a copy and keep the file somewhere safe.');
  }
}
