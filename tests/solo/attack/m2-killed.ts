// "The app is killed now": what is on disk at this moment, copied to a store of its own, so looking at it never touches the
// store the running app is still using.
import type { FileWrite } from '@electric-sql/pglite/memfs-frontend';
import { dataStoreName } from '../../../src/solo/database';
import { IdbBackend } from '../../../src/solo/idbFs';

const apply = IdbBackend.prototype.apply;
let n = 0;

/** Copies one block store; returns the copy's name. */
export async function copyStore(from: string, to = `${from}-killed-${++n}`): Promise<string> {
  const a = new IdbBackend(from);
  const b = new IdbBackend(to);
  await a.init();
  await b.init();
  const ops: { op: 'mkdir'; path: string }[] = [];
  const data: FileWrite[] = [];
  for await (const e of a.load()) {
    if (e.kind === 'dir') ops.push({ op: 'mkdir', path: e.path });
    else data.push({ path: e.path, size: e.data.length, full: true, truncate: false, chunks: e.data.length ? [{ at: 0, data: e.data }] : [] });
  }
  await apply.call(b, { ops, files: { wal: [], data, control: [] } }, { relaxedDurability: false });
  await a.close();
  await b.close();
  return to;
}

/** The same for a whole on-device server (its first slot); returns a name for openSoloDb. */
export async function killedShop(name: string): Promise<string> {
  const to = `${name}-killed-${++n}`;
  await copyStore(dataStoreName(name, 1), dataStoreName(to, 1));
  await new Promise<void>((resolve, reject) => {
    const r = indexedDB.open(`${to}-meta`, 1);
    r.onupgradeneeded = () => void r.result.createObjectStore('kv').put({ slot: 1, ready: true }, 'meta');
    r.onsuccess = () => (r.result.close(), resolve());
    r.onerror = () => reject(r.error);
  });
  return to;
}
