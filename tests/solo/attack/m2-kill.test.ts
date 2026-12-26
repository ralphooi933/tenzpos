// Attack: the app killed during the first set-up, an update, and the switch to a restored shop.
import { describe, expect, it } from 'vitest';
import { PosDb } from '../../../src/counter/db/schema';
import { dumpCounter } from '../../../src/solo/backup/counterData';
import { finishPendingRestore } from '../../../src/solo/backup/restore';
import { gunzip, gzip } from '../../../src/solo/backup/format';
import { commitRestore, dataStoreName, openSoloDb, stageRestore } from '../../../src/solo/database';
import { allMigrations } from '../../../src/solo/migrations';
import { createSoloShop, loadShop } from '../../../src/solo/shop';

const NAME = 'm2-kill';
const extra = [
  { name: '29990101000000_a', sql: 'create table public.m2_a(x int); insert into public.m2_a values (1);' },
  { name: '29990102000000_b', sql: 'create table public.m2_b(x int);' },
];
const stores = async () => (await indexedDB.databases()).map((d) => d.name!).filter((n) => n.startsWith(`${NAME}-data-`)).sort();
const killAt = (step: number) => (done: number) => {
  if (done === step) throw new Error('killed');
};
function setMeta(slot: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(`${NAME}-meta`, 1);
    r.onsuccess = () => {
      const tx = r.result.transaction('kv', 'readwrite');
      tx.objectStore('kv').put({ slot, ready: true }, 'meta');
      tx.oncomplete = () => (r.result.close(), resolve());
      tx.onerror = () => reject(tx.error);
    };
  });
}

describe('killed halfway', () => {
  it('holds: first set-up starts again, and an update leaves the shop whole and is finished next time', async () => {
    await expect(openSoloDb({ name: NAME, onProgress: killAt(40) })).rejects.toThrow('killed');
    let db = await openSoloDb({ name: NAME });
    expect(await loadShop(db)).toBeNull();
    const shop = await createSoloShop(db, { shopName: 'Kedai', ownerName: 'Aina', pin: '482913', pinIterations: 1000 });
    await db.query('select 1'); // see m2-durability.test.ts: without a later query the shop itself is lost
    // No close: killed again, then an update killed between its two migrations.
    const migrations = [...allMigrations(), ...extra];
    await expect(openSoloDb({ name: NAME, migrations, onProgress: killAt(1) })).rejects.toThrow();
    db = await openSoloDb({ name: NAME });
    expect(await loadShop(db)).toEqual(shop);
    await db.close();
    db = await openSoloDb({ name: NAME, migrations });
    expect(await loadShop(db)).toEqual(shop);
    expect((await db.query('select x from m2_a')).rows).toEqual([{ x: 1 }]);
    await db.close();
  });

  it('[S15] a restore killed just after the switch still removes the old shop’s data', async () => {
    const migrations = [...allMigrations(), ...extra];
    const db = await openSoloDb({ name: NAME, migrations });
    const old = (await stores())[0]!;
    const slot = await stageRestore(await db.dumpDataDir('none'), { name: NAME, migrations });
    await db.close();
    const counter = new PosDb('m2-kill-counter');
    await commitRestore(NAME, slot, await dumpCounter(counter));
    await setMeta(slot); // finishRestore's first write, then the battery died
    expect(await finishPendingRestore(counter, NAME)).toBe(true);
    const again = await openSoloDb({ name: NAME, migrations });
    expect(await loadShop(again)).not.toBeNull(); // the restored shop itself is fine
    await again.close();
    expect(old).not.toBe(dataStoreName(NAME, slot));
    expect(await stores()).toEqual([dataStoreName(NAME, slot)]);
  });

  it('[S14] unpacking stops at some size instead of filling the memory', async () => {
    // 48 MB of zeros in about 48 KB. No shop packs a thousand to one.
    const bomb = await gzip(new Uint8Array(48 * 1024 * 1024));
    expect(bomb.length).toBeLessThan(100_000);
    expect(await gunzip(bomb).then((b) => b.length, () => 'refused')).toBe('refused');
  });
});
