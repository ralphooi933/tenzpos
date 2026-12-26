import { PGlite } from '@electric-sql/pglite';
import { MemfsFrontendFS } from '@electric-sql/pglite/memfs-frontend';
import { IDBKeyRange, indexedDB } from 'fake-indexeddb';
import { beforeAll, describe, expect, it } from 'vitest';
import { IdbBackend } from '../../src/solo/idbFs';

beforeAll(() => Object.assign(globalThis, { indexedDB, IDBKeyRange }));

const open = async (name: string, extra: object = {}) => {
  const db = new PGlite({ fs: new MemfsFrontendFS(new IdbBackend(name)), ...extra });
  await db.waitReady;
  return db;
};

describe('the on-device file store', () => {
  it('keeps committed rows across a reopen, even without a clean close', async () => {
    const a = await open('t-reopen');
    await a.exec('create table t(id int primary key, v text)');
    await a.transaction(async (tx) => {
      await tx.query('insert into t values ($1, $2)', [1, 'x'.repeat(100_000)]);
    });
    for (let i = 2; i < 300; i++) await a.query('insert into t values ($1, $2)', [i, `row ${i}`]);
    await a.exec('delete from t where id > 200');
    await a.exec('vacuum full t'); // new files, old ones removed and truncated
    // No close: the app is killed.
    const b = await open('t-reopen');
    const r = await b.query<{ n: number; big: number }>('select count(*)::int as n, max(length(v))::int as big from t');
    expect(r.rows[0]).toEqual({ n: 200, big: 100_000 });
    await b.query('insert into t values (1000, $1)', ['after']);
    await b.close();
    const c = await open('t-reopen');
    expect((await c.query<{ n: number }>('select count(*)::int as n from t')).rows[0]!.n).toBe(201);
    await c.close();
  }, 120_000);

  it('loads a data dump into an empty store and keeps it', async () => {
    const mem = new PGlite();
    await mem.exec('create table d(x int); insert into d values (7)');
    const dump = await mem.dumpDataDir('none');
    await mem.close();
    const a = await open('t-dump', { loadDataDir: dump });
    expect((await a.query('select x from d')).rows).toEqual([{ x: 7 }]);
    await a.close();
    const b = await open('t-dump');
    expect((await b.query('select x from d')).rows).toEqual([{ x: 7 }]);
    await b.close();
  }, 120_000);
});
