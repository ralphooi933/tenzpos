// Keeps the on-device server's files in IndexedDB.
//
// PGlite's own `idb://` storage rewrites every changed FILE, and Postgres' write-ahead log files are 16 MB each, so each sale
// would rewrite 16 MB. This backend (plugged into PGlite's memory file system) stores files as 64 KB blocks and writes only the
// blocks that changed. One flush is ONE IndexedDB transaction, so a killed app leaves the previous flush or this one, never half.
// saved.ts makes every query and transaction wait for that flush, so a sale is on disk before the counter hears it was accepted.
import type { ChangeSet, FileWrite, StorageBackend, StorageEntry } from '@electric-sql/pglite/memfs-frontend';

export const BLOCK = 64 * 1024;
const ENTRIES = 'entries';
const BLOCKS = 'blocks';

interface EntryRow {
  path: string;
  kind: 'dir' | 'file';
  size: number;
}

const done = <T>(r: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });

function finished(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('The tablet could not save to its storage'));
  });
}

export function openIdb(name: string, stores: (db: IDBDatabase) => void): Promise<IDBDatabase> {
  const r = indexedDB.open(name, 1);
  r.onupgradeneeded = () => stores(r.result);
  return done(r);
}

export function deleteIdb(name: string): Promise<void> {
  return new Promise((resolve) => {
    const r = indexedDB.deleteDatabase(name);
    r.onsuccess = r.onerror = r.onblocked = () => resolve();
  });
}

/** Every key of a file's blocks, or of the blocks from `from` on. */
const blocksOf = (path: string, from = 0): IDBKeyRange => IDBKeyRange.bound([path, from], [path, Infinity]);

export class IdbBackend implements StorageBackend {
  private db: IDBDatabase | null = null;

  constructor(readonly name: string) {}

  async init(): Promise<void> {
    this.db = await openIdb(this.name, (db) => {
      db.createObjectStore(ENTRIES, { keyPath: 'path' });
      db.createObjectStore(BLOCKS);
    });
    // Another copy of the app (or a clean-up) wants this store gone: let it.
    this.db.onversionchange = () => this.db?.close();
  }

  async *load(): AsyncIterable<StorageEntry> {
    const tx = this.db!.transaction([ENTRIES, BLOCKS], 'readonly');
    // getAll is ordered by path, so a folder always comes before what is in it.
    const entries = (await done(tx.objectStore(ENTRIES).getAll())) as EntryRow[];
    for (const e of entries) {
      if (e.kind === 'dir') {
        yield { kind: 'dir', path: e.path };
        continue;
      }
      // A new transaction per file: the caller's work between files would end a shared one.
      const read = this.db!.transaction(BLOCKS, 'readonly').objectStore(BLOCKS);
      const [keys, values] = await Promise.all([done(read.getAllKeys(blocksOf(e.path))), done(read.getAll(blocksOf(e.path)))]);
      const data = new Uint8Array(e.size);
      values.forEach((v, i) => {
        const at = (keys[i] as [string, number])[1] * BLOCK;
        const block = v as Uint8Array;
        if (at < e.size) data.set(block.subarray(0, Math.min(block.length, e.size - at)), at);
      });
      yield { kind: 'file', path: e.path, data };
    }
  }

  async apply(changes: ChangeSet, { relaxedDurability }: { relaxedDurability: boolean }): Promise<void> {
    const tx = this.db!.transaction([ENTRIES, BLOCKS], 'readwrite', { durability: relaxedDurability ? 'relaxed' : 'strict' });
    const committed = finished(tx);
    committed.catch(() => undefined); // awaited below; a failure inside write() must not leave it unhandled
    try {
      const entries = tx.objectStore(ENTRIES);
      const blocks = tx.objectStore(BLOCKS);
      for (const op of changes.ops) {
        if (op.op === 'mkdir') {
          entries.put({ path: op.path, kind: 'dir', size: 0 } satisfies EntryRow);
          continue;
        }
        // Removes a file, or a folder with everything in it.
        entries.delete(op.path);
        entries.delete(IDBKeyRange.bound(`${op.path}/`, `${op.path}/￿`));
        blocks.delete(blocksOf(op.path));
        blocks.delete(IDBKeyRange.bound([`${op.path}/`, 0], [`${op.path}/￿`, Infinity]));
      }
      for (const file of [...changes.files.wal, ...changes.files.data, ...changes.files.control]) await write(entries, blocks, file);
    } catch (e) {
      try {
        tx.abort();
      } catch {
        // already aborted
      }
      throw e;
    }
    await committed;
  }

  async close(): Promise<void> {
    this.db?.close();
    this.db = null;
  }
}

async function write(entries: IDBObjectStore, blocks: IDBObjectStore, f: FileWrite): Promise<void> {
  entries.put({ path: f.path, kind: 'file', size: f.size } satisfies EntryRow);
  if (f.full) blocks.delete(blocksOf(f.path));
  else if (f.truncate) {
    blocks.delete(blocksOf(f.path, Math.ceil(f.size / BLOCK)));
    // Cut the last block too, so bytes past the new end never come back if the file grows again.
    const last = Math.floor(f.size / BLOCK);
    if (f.size % BLOCK !== 0) {
      const old = (await done(blocks.get([f.path, last]))) as Uint8Array | undefined;
      if (old && old.length > f.size % BLOCK) blocks.put(old.slice(0, f.size % BLOCK), [f.path, last]);
    }
  }
  // Blocks this write has already built, so two ranges inside one block both land.
  const built = new Map<number, Uint8Array>();
  for (const chunk of f.chunks) {
    const end = chunk.at + chunk.data.length;
    for (let i = Math.floor(chunk.at / BLOCK); i * BLOCK < end; i++) {
      const start = i * BLOCK;
      const from = Math.max(chunk.at, start);
      const to = Math.min(end, start + BLOCK);
      const length = Math.min(BLOCK, f.size - start);
      let block = built.get(i);
      if (!block) {
        block = new Uint8Array(length);
        if (!f.full && (from > start || to < start + length)) {
          const old = (await done(blocks.get([f.path, i]))) as Uint8Array | undefined;
          if (old) block.set(old.subarray(0, length));
        }
        built.set(i, block);
      }
      block.set(chunk.data.subarray(from - chunk.at, to - chunk.at), from - start);
    }
  }
  for (const [i, block] of built) blocks.put(block, [f.path, i]);
}
