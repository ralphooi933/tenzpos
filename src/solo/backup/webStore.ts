// What a computer's browser keeps for backup, beside the shop and never inside a backup: the key (in a form that can be used
// but not read out) and the folder the owner chose.
import { fromB64, importKey } from './format';
import type { Files, Folder, Vault } from './platform';
import { madeAt } from './rules';

const DB = 'tenzpos-backup';
const STORE = 'kept';

function run<T>(mode: IDBTransactionMode, job: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => void open.result.createObjectStore(STORE);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(STORE, mode);
      const request = job(tx.objectStore(STORE));
      tx.oncomplete = () => {
        db.close();
        resolve(request.result);
      };
      tx.onabort = tx.onerror = () => {
        db.close();
        reject(tx.error ?? request.error);
      };
    };
  });
}
const get = <T>(key: string): Promise<T | undefined> => run('readonly', (s) => s.get(key) as IDBRequest<T | undefined>);
const put = (key: string, value: unknown): Promise<unknown> => run('readwrite', (s) => s.put(value, key));
const drop = (key: string): Promise<unknown> => run('readwrite', (s) => s.delete(key));

/** The raw key is turned into one that no script can read back, before it is stored. */
export function webVault(): Vault {
  return {
    persistent: true,
    get: async () => null,
    async set(value) {
      const { salt, key } = JSON.parse(value) as { salt: string; key: string };
      await put('key', { salt, key: await importKey(fromB64(key)) });
    },
    key: async () => (await get<{ salt: string; key: CryptoKey }>('key')) ?? null,
    remove: async () => void (await drop('key')),
  };
}

/** Said to the owner as it is. */
export class SaidError extends Error {}
const GONE = 'The backup folder cannot be opened. If it was moved, renamed or is on a USB stick, put it back, or choose the folder again.';

type Handle = FileSystemDirectoryHandle & {
  queryPermission?(o: { mode: 'readwrite' }): Promise<PermissionState>;
  requestPermission?(o: { mode: 'readwrite' }): Promise<PermissionState>;
};
type Picker = (o: { id: string; mode: 'readwrite'; startIn: string }) => Promise<Handle>;
const picker = (): Picker | undefined => (globalThis as { showDirectoryPicker?: Picker }).showDirectoryPicker;

/** A folder on the computer, chosen once. Null where the browser has no such thing (Safari, Firefox). */
export function webFolder(): (Folder & Pick<Files, 'save' | 'list' | 'remove'>) | null {
  if (!picker()) return null;
  let handle: Handle | null = null;
  let allowed = false;
  const mode = { mode: 'readwrite' } as const;
  const need = (): Handle => {
    if (!handle || !allowed) throw new SaidError(GONE);
    return handle;
  };
  /** The folder's own troubles in plain words. */
  const said = async <T>(job: () => Promise<T>): Promise<T> => {
    try {
      return await job();
    } catch (e) {
      const name = (e as DOMException).name;
      if (name === 'NotAllowedError') allowed = false;
      if (name === 'QuotaExceededError') throw new SaidError('The backup folder is full. Make some room on that disk, then tap Back up now.');
      throw e instanceof SaidError ? e : new SaidError(GONE);
    }
  };
  return {
    get name() {
      return handle?.name ?? null;
    },
    get allowed() {
      return allowed;
    },
    async load() {
      handle = (await get<Handle>('folder')) ?? null;
      allowed = handle !== null && (await (handle.queryPermission?.(mode) ?? 'granted')) === 'granted';
    },
    async choose() {
      let chosen: Handle;
      try {
        chosen = await picker()!({ id: 'tenzpos-backup', startIn: 'documents', ...mode });
      } catch (e) {
        // Closing the window is not a fault.
        if ((e as DOMException).name === 'AbortError') return false;
        throw new SaidError('That folder could not be used. Make a new, empty folder for your backups and choose that one.');
      }
      await put('folder', chosen);
      handle = chosen;
      allowed = true;
      return true;
    },
    async allow() {
      allowed = handle !== null && (await (handle.requestPermission?.(mode) ?? 'granted')) === 'granted';
      return allowed;
    },
    save: (name, bytes) =>
      said(async () => {
        const file = await need().getFileHandle(name, { create: true });
        const out = await file.createWritable();
        try {
          await out.write(bytes as Uint8Array<ArrayBuffer>);
        } catch (e) {
          await out.abort().catch(() => undefined);
          throw e;
        }
        // The file is put in place only now, so a half-written one never looks like a backup.
        await out.close();
        const size = (await file.getFile()).size;
        if (size !== bytes.byteLength) throw new SaidError('The backup file was not written completely. Tap Back up now to try again.');
      }),
    list: () =>
      said(async () => {
        const found: Awaited<ReturnType<Files['list']>> = [];
        for await (const entry of (need() as unknown as { values(): AsyncIterable<FileSystemHandle> }).values()) {
          if (entry.kind !== 'file' || !entry.name.endsWith('.tenzpos')) continue;
          const file = await (entry as FileSystemFileHandle).getFile();
          found.push({ id: entry.name, name: entry.name, createdAt: madeAt(entry.name) ?? new Date(file.lastModified).toISOString(), good: file.size > 0 });
        }
        return found;
      }),
    remove: (id) => said(() => need().removeEntry(id)),
  };
}
