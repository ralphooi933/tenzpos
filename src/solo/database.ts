// The on-device server: a persistent PGlite database that keeps itself up to date with the app's migrations.
//
// A small "meta" store says which data store is in use and whether it was ever finished. An update never changes the store in
// use: the data is copied to a new store, the new migrations run there, and only when all of them succeeded is the pointer moved.
// A failed update therefore leaves the shop exactly as it was.
import { PGlite, type PGliteOptions } from '@electric-sql/pglite';
import { MemfsFrontendFS } from '@electric-sql/pglite/memfs-frontend';
import { deleteIdb, IdbBackend, openIdb } from './idbFs';
import { BackupError } from './backup/format';
import { allMigrations, type Migration } from './migrations';
import { keepSaved } from './saved';

export const SOLO_DB = 'tenzpos-solo';

/** The update could not be applied. The shop's data is unchanged. */
export class UpdateFailedError extends Error {
  constructor(readonly migration: string, cause: unknown) {
    super(`The update could not be applied (${migration})`, { cause });
    this.name = 'UpdateFailedError';
  }
}

/** The data was written by a newer version of the app than this one. */
export class NewerDataError extends Error {
  constructor() {
    super('This app is older than the data on this tablet');
    this.name = 'NewerDataError';
  }
}

/** A shop was set up on this tablet, but its data is not there. Never answered by silently starting an empty one. */
export class MissingDataError extends Error {
  constructor() {
    super('The shop data on this tablet could not be found');
    this.name = 'MissingDataError';
  }
}

export interface OpenOptions {
  /** Names the stores (tests use their own). */
  name?: string;
  migrations?: Migration[];
  /** Called before each migration that is about to run. */
  onProgress?: (done: number, total: number) => void;
}

interface Meta {
  slot: number;
  /** True once the store has been built completely. */
  ready: boolean;
}

async function metaStore<T>(name: string, mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openIdb(`${name}-meta`, (d) => void d.createObjectStore('kv'));
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction('kv', mode, { durability: 'strict' });
      const r = run(tx.objectStore('kv'));
      tx.oncomplete = () => resolve(r.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

const readMeta = (name: string): Promise<Meta | undefined> => metaStore(name, 'readonly', (s) => s.get('meta') as IDBRequest<Meta | undefined>);
const writeMeta = async (name: string, meta: Meta): Promise<void> => {
  await metaStore(name, 'readwrite', (s) => s.put(meta, 'meta'));
};

export const dataStoreName = (name: string, slot: number): string => `${name}-data-${slot}`;

async function openSlot(name: string, slot: number, extra: Partial<PGliteOptions> = {}): Promise<PGlite> {
  const fs = new MemfsFrontendFS(new IdbBackend(dataStoreName(name, slot)));
  const db = new PGlite({ ...extra, fs });
  await db.waitReady;
  keepSaved(db, fs);
  return db;
}

async function appliedMigrations(db: PGlite): Promise<string[] | null> {
  const t = await db.query<{ t: string | null }>(`select to_regclass('solo.schema_migrations')::text as t`);
  if (!t.rows[0]?.t) return null;
  return (await db.query<{ name: string }>('select name from solo.schema_migrations order by name')).rows.map((r) => r.name);
}

/** Each migration and its record commit together, so a killed app carries on from the last finished one. */
async function apply(db: PGlite, pending: Migration[], onProgress?: OpenOptions['onProgress']): Promise<void> {
  for (const [i, m] of pending.entries()) {
    onProgress?.(i, pending.length);
    try {
      await db.transaction(async (tx) => {
        await tx.exec(m.sql);
        await tx.query('insert into solo.schema_migrations (name) values ($1)', [m.name]);
      });
    } catch (e) {
      throw new UpdateFailedError(m.name, e);
    }
    // A migration may set session settings; every one starts clean, as on a server.
    await db.exec('reset all');
  }
}

const SETUP = `
  create schema if not exists solo;
  create table if not exists solo.schema_migrations (name text primary key, applied_at timestamptz not null default now());
`;

/** Solo's own few tables, in a schema the API roles cannot reach. Run at every start, so a newer app can add one. */
const LOCAL_TABLES = `
  create table if not exists solo.shop (one boolean primary key default true check (one), shop_id uuid not null,
    owner_user_id uuid not null, device_user_id uuid not null);
  create table if not exists solo.managers (staff_id text primary key, user_id uuid not null);
  create table if not exists solo.files (path text primary key, data_url text not null);
`;

async function create(name: string, slot: number, opts: OpenOptions): Promise<PGlite> {
  // Whatever an interrupted first start left behind is thrown away: nothing was ever sold from it.
  await deleteIdb(dataStoreName(name, slot));
  await writeMeta(name, { slot, ready: false });
  const db = await openSlot(name, slot);
  try {
    // Postgres keeps up to 1 GB of write-ahead log by default; a tablet keeps far less. Read at the next start.
    await db.exec(`alter system set max_wal_size = '64MB'`);
    await db.exec(`alter system set min_wal_size = '32MB'`);
    await db.exec(SETUP);
    await apply(db, opts.migrations ?? allMigrations(), opts.onProgress);
  } catch (e) {
    await db.close();
    throw e;
  }
  await writeMeta(name, { slot, ready: true });
  return db;
}

// --- Restoring from a backup -----------------------------------------------------------------------------------------

export interface PendingRestore {
  slot: number;
  /** The counter's data that goes with it (see backup/restore.ts). */
  counter: unknown;
}

/** The Postgres major version inside this app's PGlite. Its test fails when an upgrade changes it. */
export const PG_MAJOR = 18;

/**
 * The version that wrote a tar of database files, from its top PG_VERSION file; null when there is none. Read before the engine
 * is asked to open the files: it fails on another version's in a way that cannot be told from a full tablet.
 */
async function tarPgMajor(dump: Blob): Promise<number | null> {
  const tar = new Uint8Array(await dump.arrayBuffer());
  const text = (from: number, length: number): string => new TextDecoder().decode(tar.subarray(from, from + length)).replace(/\0.*$/s, '');
  let found: number | null = null;
  let depth = Infinity;
  for (let at = 0; at + 512 <= tar.length; ) {
    const name = text(at, 100);
    const size = parseInt(text(at + 124, 12).trim() || '0', 8) || 0;
    const parts = name.split('/').filter((s) => s !== '' && s !== '.');
    if (parts.at(-1) === 'PG_VERSION' && parts.length < depth) {
      depth = parts.length;
      found = Number.parseInt(text(at + 512, size), 10);
    }
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return found;
}

/**
 * Opens a backup's database files in a new store beside the one in use, brings it up to date, and closes it. Nothing in use is
 * touched; a failure leaves no trace. Returns the new store's slot.
 */
export async function stageRestore(dump: Blob, opts: OpenOptions & { check?: (db: PGlite) => Promise<void> } = {}): Promise<number> {
  const name = opts.name ?? SOLO_DB;
  const migrations = opts.migrations ?? allMigrations();
  const slot = ((await readMeta(name))?.slot ?? 0) + 1;
  await deleteIdb(dataStoreName(name, slot));
  let db: PGlite | null = null;
  try {
    const major = await tarPgMajor(dump);
    if (major !== null && major !== PG_MAJOR) throw new BackupError('engine');
    db = await openSlot(name, slot, { loadDataDir: dump });
    const applied = await appliedMigrations(db);
    if (applied === null) throw new MissingDataError();
    const known = new Set(migrations.map((m) => m.name));
    if (applied.some((a) => !known.has(a))) throw new NewerDataError();
    await opts.check?.(db);
    const done = new Set(applied);
    await apply(db, migrations.filter((m) => !done.has(m.name)), opts.onProgress);
    await db.exec(LOCAL_TABLES);
    await db.close();
    return slot;
  } catch (e) {
    await db?.close();
    await deleteIdb(dataStoreName(name, slot));
    throw e;
  }
}

const PENDING = 'restore';

/** The one write that decides a restore happens. */
export async function commitRestore(name: string, slot: number, counter: unknown): Promise<void> {
  await metaStore(name, 'readwrite', (s) => s.put({ slot, counter } satisfies PendingRestore, PENDING));
}

export const pendingRestore = (name: string = SOLO_DB): Promise<PendingRestore | undefined> =>
  metaStore(name, 'readonly', (s) => s.get(PENDING) as IDBRequest<PendingRestore | undefined>);

/** Moves to the restored store and forgets the old one. Safe to repeat. */
export async function finishRestore(name: string = SOLO_DB): Promise<void> {
  const pending = await pendingRestore(name);
  if (!pending) return;
  const old = (await readMeta(name))?.slot;
  await writeMeta(name, { slot: pending.slot, ready: true });
  await metaStore(name, 'readwrite', (s) => s.delete(PENDING));
  if (old !== undefined && old !== pending.slot) await deleteIdb(dataStoreName(name, old));
}

export async function openSoloDb(opts: OpenOptions = {}): Promise<PGlite> {
  const db = await openUpToDate(opts);
  await db.exec(LOCAL_TABLES);
  await removeUnused(opts.name ?? SOLO_DB);
  return db;
}

/**
 * Data stores left by a restore or update that was killed just after the switch. Only once the store in use has opened, and
 * never while a restore waits to be carried out. Slots count up from 1, one at a time.
 */
async function removeUnused(name: string): Promise<void> {
  const used = (await readMeta(name))?.slot;
  if (used === undefined || (await pendingRestore(name))) return;
  for (let slot = 1; slot <= used + 1; slot++) if (slot !== used) await deleteIdb(dataStoreName(name, slot));
}

async function openUpToDate(opts: OpenOptions): Promise<PGlite> {
  const name = opts.name ?? SOLO_DB;
  const migrations = opts.migrations ?? allMigrations();
  const meta = await readMeta(name);
  if (!meta?.ready) return create(name, meta?.slot ?? 1, opts);

  const db = await openSlot(name, meta.slot);
  const applied = await appliedMigrations(db);
  if (applied === null) {
    await db.close();
    throw new MissingDataError();
  }
  const known = new Set(migrations.map((m) => m.name));
  if (applied.some((a) => !known.has(a))) {
    await db.close();
    throw new NewerDataError();
  }
  const done = new Set(applied);
  const pending = migrations.filter((m) => !done.has(m.name));
  if (pending.length === 0) return db;

  // Update: work on a copy, and move to it only when every new migration has succeeded.
  const snapshot = await db.dumpDataDir('none');
  await db.close();
  const next = meta.slot + 1;
  await deleteIdb(dataStoreName(name, next));
  let copy: PGlite | null = null;
  try {
    copy = await openSlot(name, next, { loadDataDir: snapshot });
    await apply(copy, pending, opts.onProgress);
  } catch (e) {
    await copy?.close();
    await deleteIdb(dataStoreName(name, next));
    throw e instanceof UpdateFailedError ? e : new UpdateFailedError(pending[0]!.name, e);
  }
  await writeMeta(name, { slot: next, ready: true });
  await deleteIdb(dataStoreName(name, meta.slot));
  return copy;
}
