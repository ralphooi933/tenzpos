// Opening a backup and putting it on this tablet.
//
// Everything that can fail happens first, beside the data in use: the file is checked, the server's copy is opened in a new
// store and updated there, the counter's data is updated in a scratch database. Only then is one record written that says
// "switch to this". The switch itself is carried out at the next start (see finishPendingRestore), so a tablet switched off in
// the middle ends up either as before or fully restored.
import type { PosDb, PosDbOptions } from '../../counter/db/schema';
import type { Deps } from '../../counter/services/deps';
import { commitRestore, NewerDataError, PG_MAJOR, pendingRestore, finishRestore, SOLO_DB, stageRestore, type OpenOptions } from '../database';
import { allMigrations } from '../migrations';
import { counterVersion, replaceCounter, upgradeCounter, type CounterDump } from './counterData';
import { BackupError, decryptBackup, keyInfoOf, openKey, readBackup, type BackupKey, type ParsedBackup } from './format';
import { engineMajor, unpack } from './snapshot';

export { readBackup, keyInfoOf };

export interface Opened {
  parsed: ParsedBackup;
  key: BackupKey & { raw: Uint8Array };
  payload: Uint8Array;
}

/** The password, then the checks that need it. Nothing is written. */
export async function openBackup(parsed: ParsedBackup, password: string): Promise<Opened> {
  const key = await openKey(password, keyInfoOf(parsed.header));
  return { parsed, key, payload: await decryptBackup(parsed, key) };
}

export interface RestoreOptions {
  db?: OpenOptions;
  indexedDb?: PosDbOptions;
  /** The state the backup has after the restore, so automatic backups carry on. */
  backupState?: unknown;
}

/** Prepares the restore and marks it to be applied. The app must be restarted (reloaded) straight afterwards. */
export async function restoreBackup(deps: Deps, opened: Opened, opts: RestoreOptions = {}): Promise<void> {
  const { header } = opened.parsed;
  const migrations = opts.db?.migrations ?? allMigrations();
  if (!migrations.some((m) => m.name === header.schema)) throw new BackupError('newer');
  const current = counterVersion(deps.db);
  if (header.dbVersion > current) throw new BackupError('newer');
  if (header.pgMajor !== PG_MAJOR) throw new BackupError('engine');
  const parts = await unpack(opened.payload);
  let counter: CounterDump = await upgradeCounter(parts.counter, current, opts.indexedDb);
  if (opts.backupState !== undefined) {
    // A new line of backups: nothing made before this restore is ever thrown away for what is made after it.
    const line = [...crypto.getRandomValues(new Uint8Array(4))].map((x) => x.toString(16).padStart(2, '0')).join('');
    counter = withMeta(counter, 'soloBackup', { ...(opts.backupState as object), line, keptOlder: true, released: [] });
  }
  let slot: number;
  try {
    slot = await stageRestore(new Blob([parts.server], { type: 'application/x-tar' }), {
      ...opts.db,
      check: async (db) => {
        if ((await engineMajor(db)) !== header.pgMajor) throw new BackupError('engine');
      },
    });
  } catch (e) {
    if (e instanceof BackupError) throw e;
    if (e instanceof NewerDataError) throw new BackupError('newer');
    throw e;
  }
  await commitRestore(opts.db?.name ?? SOLO_DB, slot, counter);
}

function withMeta(dump: CounterDump, key: string, value: unknown): CounterDump {
  const meta = dump.tables.meta!;
  const rows = [...meta.rows.filter((r) => (r as { key: string }).key !== key), { key, value }];
  return { ...dump, tables: { ...dump.tables, meta: { ...meta, rows } } };
}

/** Run at every start, before anything reads the data: carries out a restore that was prepared. True when it did. */
export async function finishPendingRestore(db: PosDb, name: string = SOLO_DB): Promise<boolean> {
  const pending = await pendingRestore(name);
  if (!pending) return false;
  await replaceCounter(db, pending.counter as CounterDump);
  await finishRestore(name);
  // A cart left from before the restore belongs to the old data.
  globalThis.sessionStorage?.clear();
  return true;
}
