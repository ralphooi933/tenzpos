// A whole shop: backed up, restored on another tablet, and compared. Also an older app's backup, and a restore cut off halfway.
import Dexie from 'dexie';
import { IDBKeyRange, indexedDB } from 'fake-indexeddb';
import { beforeAll, describe, expect, it } from 'vitest';
import { ensureBlankSettings } from '../../src/counter/db/seed';
import { PosDb, SCHEMA_V3 } from '../../src/counter/db/schema';
import type { Deps } from '../../src/counter/services/deps';
import { completeSale } from '../../src/counter/services/sales';
import { openShift } from '../../src/counter/services/shift';
import { bindLocal } from '../../src/counter/sync/pull';
import { localRuntime } from '../../src/counter/ui/SyncContext';
import { decodeCounter, dumpCounter, encodeCounter, upgradeCounter, type CounterDump } from '../../src/solo/backup/counterData';
import { BackupError, newKey, writeBackup, type BackupKey, type HeaderFields } from '../../src/solo/backup/format';
import { finishPendingRestore, openBackup, readBackup, restoreBackup } from '../../src/solo/backup/restore';
import { pack, shopInfo, takeSnapshot } from '../../src/solo/backup/snapshot';
import { openSoloDb, pendingRestore } from '../../src/solo/database';
import { allMigrations } from '../../src/solo/migrations';
import { officeDeps } from '../../src/solo/officeDeps';
import { addSampleMenu } from '../../src/solo/sample';
import { createSoloShop, saveFile } from '../../src/solo/shop';
import { localTransport } from '../../src/solo/transport';
import { setMode } from '../../src/shared/mode';

beforeAll(() => {
  Object.assign(globalThis, { indexedDB, IDBKeyRange });
  setMode({ edition: 'full', run: 'device' });
});

const realDeps = (name: string): Deps => ({ db: new PosDb(name), now: () => new Date(), newId: () => crypto.randomUUID(), pinIterations: 1000 });
const PASSWORD = 'kedai aina 2026';

const tables = async (db: Awaited<ReturnType<typeof openSoloDb>>) => {
  const names = (await db.query<{ t: string }>(
    `select format('%I.%I', table_schema, table_name) as t from information_schema.tables
      where table_schema in ('public', 'auth', 'app', 'solo') and table_type = 'BASE TABLE' order by 1`,
  )).rows.map((r) => r.t);
  const out: Record<string, unknown[]> = {};
  for (const t of names) out[t] = (await db.query<{ r: unknown }>(`select to_jsonb(x) as r from ${t} x order by to_jsonb(x)::text`)).rows;
  return out;
};

async function backupOf(deps: Deps, db: Awaited<ReturnType<typeof openSoloDb>>, key: BackupKey, patch: Partial<HeaderFields> = {}) {
  const info = await shopInfo(db);
  const parts = await takeSnapshot(deps.db, db);
  const file = await writeBackup(key, {
    appVersion: 'test', createdAt: new Date().toISOString(), dbVersion: parts.counter.dbVersion, hint: '', ...info, ...patch,
  }, await pack(parts));
  return { file, parts };
}

describe('backup and restore of a whole shop', () => {
  it('brings everything back, with unsent sales still queued and delivered once', async () => {
    const deps = realDeps('br-counter');
    await ensureBlankSettings(deps);
    const db = await openSoloDb({ name: 'br' });
    const shop = await createSoloShop(db, { shopName: 'Kedai Aina', ownerName: 'Aina', pin: '482913', pinIterations: 1000 });
    const transport = localTransport(db, shop.deviceUserId);
    await bindLocal(deps, transport);
    const sync = localRuntime(deps, transport);
    await addSampleMenu(officeDeps(db, shop.ownerUserId, new Map()));
    await saveFile(db, 'x/logo.png', 'data:image/png;base64,AAAA');
    const flush = async () => {
      sync.scheduler!.syncNow();
      await new Promise((r) => setTimeout(r, 700));
      await sync.scheduler!.settled();
    };
    await flush();
    const owner = (await deps.db.staff.toArray())[0]!;
    const coffee = (await deps.db.variants.toArray()).find((v) => v.name.startsWith('Coffee'))!;
    await openShift(deps, owner.id, 10_000);
    const sell = (requestId: string) => completeSale(deps, {
      requestId, staffId: owner.id, tenderedSen: 2_000,
      cart: { lines: [{ lineId: 'l1', variantId: coffee.id, qty: 2, manualDiscount: null }], cartManualDiscount: null, voucherCode: null, paymentMethod: 'cash' },
    });
    await sell('sale-delivered');
    for (let i = 0; i < 40 && (await deps.db.outbox.count()) > 0; i++) await flush();
    // The second sale is backed up before it reaches the server.
    sync.scheduler!.stop();
    await sync.scheduler!.settled();
    await sell('sale-queued');
    expect(await deps.db.outbox.count()).toBeGreaterThan(0);
    await deps.db.meta.put({ key: 'soloBackup', value: { secretState: true } });

    const key = await newKey(PASSWORD, 1000);
    const serverBefore = await tables(db);
    const counterBefore = await dumpCounter(deps.db);
    const { file } = await backupOf(deps, db, key);
    await db.close();

    // A new tablet, with nothing on it.
    const fresh = realDeps('br-counter-new');
    await ensureBlankSettings(fresh);
    const empty = await openSoloDb({ name: 'br-new' });
    const parsed = await readBackup(file);
    await expect(openBackup(parsed, 'not the password')).rejects.toMatchObject({ problem: 'wrong-password' });
    await restoreBackup(fresh, await openBackup(parsed, PASSWORD), { db: { name: 'br-new' } });
    await empty.close();
    // The switch happens at the next start.
    expect(await pendingRestore('br-new')).toBeTruthy();
    expect(await finishPendingRestore(fresh.db, 'br-new')).toBe(true);
    expect(await finishPendingRestore(fresh.db, 'br-new')).toBe(false);

    const restored = await openSoloDb({ name: 'br-new' });
    expect(await tables(restored)).toEqual(serverBefore);
    expect(await dumpCounter(fresh.db)).toEqual(counterBefore);
    expect(await fresh.db.meta.get('soloBackup')).toBeUndefined();

    // The queued sale goes through, once; the delivered one is not doubled.
    const again = localTransport(restored, shop.deviceUserId);
    const sync2 = localRuntime(fresh, again);
    for (let i = 0; i < 40 && (await fresh.db.outbox.count()) > 0; i++) {
      sync2.scheduler!.syncNow();
      await new Promise((r) => setTimeout(r, 700));
      await sync2.scheduler!.settled();
    }
    sync2.scheduler!.stop();
    expect(await fresh.db.outbox.count()).toBe(0);
    expect(await fresh.db.syncProblems.count()).toBe(0);
    expect((await restored.query('select count(*)::int as n from sales')).rows).toEqual([{ n: 2 }]);
    await restored.close();
  });

  it('upgrades a backup from an older app, and refuses one from a newer app without touching anything', async () => {
    const all = allMigrations();
    const first = all.filter((m) => m.name < '20261210000000');
    const old = await openSoloDb({ name: 'br-old', migrations: first });
    await old.exec(`
      insert into auth.users (id, email) values ('00000000-0000-4000-8000-000000000001', 'o@solo.local');
    `);
    await old.query(`select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000001', false)`);
    const shopId = (await old.query<{ id: string }>(`select create_shop('Old Cafe') as id`)).rows[0]!.id;
    await old.exec(`reset all`);
    await old.query('insert into solo.shop (shop_id, owner_user_id, device_user_id) values ($1, $2, $2)', [shopId, '00000000-0000-4000-8000-000000000001']);
    // The counter as an older app kept it (version 3, a pre-order still called "paid").
    const counterDb = new Dexie('br-old-counter');
    counterDb.version(3).stores(SCHEMA_V3);
    await counterDb.open();
    await counterDb.table('preorders').put({ id: 'p1', status: 'paid', pickupAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' });
    const v3: CounterDump = {
      dbVersion: 3,
      tables: Object.fromEntries(await Promise.all(counterDb.tables.map(async (t) => [
        t.name, { schema: [t.schema.primKey.src, ...t.schema.indexes.map((i) => i.src)].join(', '), rows: await t.toArray() },
      ]))),
    };
    counterDb.close();

    const key = await newKey(PASSWORD, 1000);
    const info = await shopInfo(old);
    const server = (await takeSnapshot(new PosDb('br-old-empty'), old)).server;
    const fields: HeaderFields = { appVersion: '0.0.9', createdAt: new Date().toISOString(), dbVersion: 3, hint: '', ...info };
    const file = await writeBackup(key, fields, await pack({ counter: v3, server }));
    await old.close();

    const deps = realDeps('br-old-new');
    await ensureBlankSettings(deps);
    await restoreBackup(deps, await openBackup(await readBackup(file), PASSWORD), { db: { name: 'br-up' } });
    await finishPendingRestore(deps.db, 'br-up');
    expect(await deps.db.preorders.get('p1')).toMatchObject({ status: 'open', dueSen: null });
    const up = await openSoloDb({ name: 'br-up' });
    expect((await up.query('select name from shops')).rows).toEqual([{ name: 'Old Cafe' }]);
    expect((await up.query('select count(*)::int as n from solo.schema_migrations')).rows).toEqual([{ n: all.length }]);
    await up.close();

    // Newer than this app: a later database update, or a later counter database.
    for (const patch of [{ schema: '99999999999999_later' }, { dbVersion: 999 }]) {
      const newer = await writeBackup(key, { ...fields, ...patch }, await pack({ counter: v3, server }));
      await expect(restoreBackup(deps, await openBackup(await readBackup(newer), PASSWORD), { db: { name: 'br-up' } }))
        .rejects.toMatchObject({ problem: 'newer' });
    }
    // Rubbish inside a well-formed file leaves no half restore behind.
    const junk = await writeBackup(key, fields, new Uint8Array([1, 2, 3]));
    await expect(restoreBackup(deps, await openBackup(await readBackup(junk), PASSWORD), { db: { name: 'br-up' } }))
      .rejects.toBeInstanceOf(BackupError);
    expect(await pendingRestore('br-up')).toBeUndefined();
    const still = await openSoloDb({ name: 'br-up' });
    expect((await still.query('select name from shops')).rows).toEqual([{ name: 'Old Cafe' }]);
    await still.close();
  });

  it('keeps dates and bytes in the counter data', async () => {
    const dump: CounterDump = { dbVersion: 13, tables: { meta: { schema: 'key', rows: [{ key: 'a', value: new Date(5) }, { key: 'b', value: new Uint8Array([1, 2]) }] } } };
    expect(decodeCounter(encodeCounter(dump))).toEqual(dump);
    expect(await upgradeCounter(dump, 13)).toBe(dump);
  });
});
