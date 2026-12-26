// "Saved" means on disk.
//
// PGlite keeps the database in memory and copies the changed blocks to IndexedDB afterwards. Left alone, its transaction() answers
// before that copy is made (COMMIT runs while it still counts as "in a transaction", so it skips the copy), and two calls at once
// can share one pending copy so that one of them is answered early. keepSaved() closes both: every query and transaction answers
// only when what it wrote is stored, and throws NotSavedError when it could not be. The change then stays in memory and goes out
// with the next copy that succeeds; nothing here needs a restart.
import type { PGlite } from '@electric-sql/pglite';
import type { MemfsFrontendFS } from '@electric-sql/pglite/memfs-frontend';

export class NotSavedError extends Error {
  constructor(cause: unknown) {
    super('Not saved yet: the storage on this device may be full. Keep TenzPOS open and free some space, then check it is there.', { cause });
    this.name = 'NotSavedError';
  }
}

let failing = false;
const listeners = new Set<() => void>();
/** True from a write that could not be stored until one succeeds again. */
export const saveFailing = (): boolean => failing;
export function onSaveStatus(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}
function report(now: boolean): void {
  if (failing === now) return;
  failing = now;
  for (const fn of listeners) fn();
}

export function keepSaved(db: PGlite, fs: MemfsFrontendFS): void {
  // PGlite calls this after each query outside a transaction. Go to the file system itself, whose calls queue one after another,
  // so each one resolves only when everything written before it is stored.
  db.syncToFs = async () => {
    try {
      await fs.syncToFs(false);
    } catch (e) {
      report(true);
      throw new NotSavedError(e);
    }
    report(false);
  };
  const transaction = db.transaction.bind(db);
  db.transaction = (async (run) => {
    // Nothing new is begun while earlier writes cannot be stored.
    await db.syncToFs();
    try {
      const result = await transaction(run);
      await db.syncToFs();
      return result;
    } catch (e) {
      // A BEGIN whose own copy failed is left open by PGlite.
      if (db.isInTransaction()) await db.exec('rollback').catch(() => undefined);
      throw e;
    }
  }) as PGlite['transaction'];
}
