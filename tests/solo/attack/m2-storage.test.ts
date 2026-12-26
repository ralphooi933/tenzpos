// Attack: the block store under the on-device database. Random writes against a plain model, and a full disk.
import { PGlite } from '@electric-sql/pglite';
import { MemfsFrontendFS, type FileWrite } from '@electric-sql/pglite/memfs-frontend';
import { describe, expect, it } from 'vitest';
import { BLOCK, IdbBackend } from '../../../src/solo/idbFs';

let seed = 42;
const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) >>> 8) % n;

describe('the block store', () => {
  it('holds: equals a plain model through 300 random writes, cuts, growths and removals', async () => {
    const b = new IdbBackend('m2-fuzz');
    await b.init();
    const model = new Map<string, Uint8Array>();
    for (let step = 0; step < 300; step++) {
      const path = `/d/f${rnd(4)}`;
      if (rnd(12) === 0) {
        model.delete(path);
        await b.apply({ ops: [{ op: 'remove', path }], files: { wal: [], data: [], control: [] } }, { relaxedDurability: false });
        continue;
      }
      const old = model.get(path);
      const full = !old || rnd(6) === 0;
      const size = rnd(3 * BLOCK) + 1;
      const next = new Uint8Array(size);
      const truncate = !full && size < old!.length;
      if (!full) next.set(old!.subarray(0, size));
      const chunks: FileWrite['chunks'] = [];
      if (full) {
        for (let i = 0; i < size; i++) next[i] = rnd(256);
        chunks.push({ at: 0, data: next.slice() });
      } else {
        // Growth leaves zeros, then a few small ranges change.
        if (size > old!.length) chunks.push({ at: old!.length, data: next.slice(old!.length) });
        for (let k = 0; k < 3; k++) {
          const at = rnd(size);
          const data = new Uint8Array(Math.min(size - at, rnd(5000) + 1)).fill(rnd(256));
          next.set(data, at);
          chunks.push({ at, data });
        }
      }
      model.set(path, next);
      await b.apply({ ops: [], files: { wal: [], data: [{ path, size, full, truncate, chunks }], control: [] } }, { relaxedDurability: false });
    }
    const got = new Map<string, Uint8Array>();
    for await (const e of b.load()) if (e.kind === 'file') got.set(e.path, e.data);
    expect([...got.keys()].sort()).toEqual([...model.keys()].sort());
    for (const [p, d] of model) expect(Buffer.compare(Buffer.from(got.get(p)!), Buffer.from(d)), p).toBe(0);
    await b.close();
  });

  it('holds: a full disk loses nothing that is said to be saved, and the database opens again', async () => {
    const backend = new IdbBackend('m2-full');
    const real = backend.apply.bind(backend);
    let full = false;
    backend.apply = async (c, o) => {
      if (full) throw new DOMException('no room', 'QuotaExceededError');
      return real(c, o);
    };
    const db = new PGlite({ fs: new MemfsFrontendFS(backend) });
    await db.waitReady;
    await db.exec('create table t(id int primary key, v text)');
    await db.query('insert into t values (1, $1)', ['before']);
    full = true;
    const refused = await db.query('insert into t values (2, $1)', ['x'.repeat(200_000)]).then(() => false, () => true);
    const refusedAgain = await db.query('insert into t values (3, $1)', ['y']).then(() => false, () => true);
    // Killed while the disk is full: the data from before is whole.
    const killed = new PGlite({ fs: new MemfsFrontendFS(new IdbBackend('m2-full')) });
    expect((await killed.query('select id from t order by id')).rows).toEqual([{ id: 1 }]);
    await killed.close();
    expect([refused, refusedAgain]).toEqual([true, true]);
  });

  it('holds: writes missed while the disk was full are saved with the next one', async () => {
    const backend = new IdbBackend('m2-later');
    const real = backend.apply.bind(backend);
    let full = false;
    backend.apply = async (c, o) => {
      if (full) throw new DOMException('no room', 'QuotaExceededError');
      return real(c, o);
    };
    const db = new PGlite({ fs: new MemfsFrontendFS(backend) });
    await db.waitReady;
    await db.exec('create table t(id int primary key, v text)');
    full = true;
    await db.query('insert into t values (1, $1)', ['x'.repeat(200_000)]).catch(() => undefined);
    full = false;
    await db.query('insert into t values (2, $1)', ['after']);
    // Killed, no close.
    const again = new PGlite({ fs: new MemfsFrontendFS(new IdbBackend('m2-later')) });
    expect((await again.query('select id, length(v)::int as n from t order by id')).rows).toEqual([{ id: 1, n: 200_000 }, { id: 2, n: 5 }]);
    await again.close();
  });
});
