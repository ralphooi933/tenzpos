import { IDBKeyRange, indexedDB } from 'fake-indexeddb';
import { beforeAll, describe, expect, it } from 'vitest';
import { dataStoreName, MissingDataError, NewerDataError, openSoloDb, UpdateFailedError } from '../../src/solo/database';
import { deleteIdb } from '../../src/solo/idbFs';
import { allMigrations } from '../../src/solo/migrations';

beforeAll(() => Object.assign(globalThis, { indexedDB, IDBKeyRange }));

const all = allMigrations();
// The shape a server had before the later stages.
const first = all.filter((m) => m.name < '20261210000000');

describe('the on-device database', () => {
  it('applies only new migrations on an update, keeps the data, and rolls back a failed update', async () => {
    const name = 'db-upgrade';
    const old = await openSoloDb({ name, migrations: first });
    await old.exec(`
      insert into auth.users (id, email) values ('00000000-0000-4000-8000-000000000001', 'o@solo.local');
      create table public.keep_me (v text);
      insert into public.keep_me values ('still here');
    `);
    await old.query(`select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000001', false)`);
    await old.query(`select create_shop('Upgrade Cafe')`);
    await old.close();

    const broken = [...all, { name: '99999999999999_broken', sql: 'create table public.half (x int); select no_such_function();' }];
    await expect(openSoloDb({ name, migrations: broken })).rejects.toThrow(UpdateFailedError);

    // Untouched by the failure: the old version still opens it, with none of the newer changes.
    const after = await openSoloDb({ name, migrations: first });
    expect((await after.query(`select v from public.keep_me`)).rows).toEqual([{ v: 'still here' }]);
    expect((await after.query(`select to_regclass('public.half')::text as t, to_regclass('public.reservations')::text as r`)).rows)
      .toEqual([{ t: null, r: null }]);
    await after.close();

    const ran: number[] = [];
    const upgraded = await openSoloDb({ name, migrations: all, onProgress: (_d, total) => ran.push(total) });
    expect(ran.length).toBe(all.length - first.length);
    expect((await upgraded.query(`select name from public.shops`)).rows).toEqual([{ name: 'Upgrade Cafe' }]);
    expect((await upgraded.query(`select v from public.keep_me`)).rows).toEqual([{ v: 'still here' }]);
    expect((await upgraded.query(`select count(*)::int as n from solo.schema_migrations`)).rows).toEqual([{ n: all.length }]);
    await upgraded.close();

    const again = await openSoloDb({ name, migrations: all, onProgress: () => ran.push(-1) });
    expect(ran).not.toContain(-1);
    await again.close();

    // An older app than the data says so instead of running against it.
    await expect(openSoloDb({ name, migrations: first })).rejects.toThrow(NewerDataError);
    // Data that has vanished is never silently replaced by an empty shop.
    for (const slot of [1, 2, 3]) await deleteIdb(dataStoreName(name, slot));
    await expect(openSoloDb({ name, migrations: all })).rejects.toThrow(MissingDataError);
  }, 600_000);

  it('keeps its write log small, so the data on a tablet does not balloon', async () => {
    const db = await openSoloDb({ name: 'db-wal' });
    await db.close();
    const again = await openSoloDb({ name: 'db-wal' });
    expect((await again.query<{ v: string }>(`select current_setting('max_wal_size') v`)).rows[0]!.v).toBe('64MB');
    await again.close();
  });
});
