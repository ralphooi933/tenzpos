// Attack: a real on-device shop through mistakes and accidents. Each test states what should be true.
import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, describe, expect, it } from 'vitest';
import { ensureBlankSettings } from '../../../src/counter/db/seed';
import { PosDb } from '../../../src/counter/db/schema';
import type { Deps } from '../../../src/counter/services/deps';
import { completeSale } from '../../../src/counter/services/sales';
import { openShift } from '../../../src/counter/services/shift';
import { localRuntime } from '../../../src/counter/ui/SyncContext';
import { dumpCounter, replaceCounter } from '../../../src/solo/backup/counterData';
import { keyInfoOf, openBackup, readBackup, restoreBackup, finishPendingRestore } from '../../../src/solo/backup/restore';
import { memoryVault, type BackupPlatform } from '../../../src/solo/backup/platform';
import { health } from '../../../src/solo/backup/rules';
import { BackupService, emptyState, vaultEntry } from '../../../src/solo/backup/service';
import { pack, takeSnapshot, unpack } from '../../../src/solo/backup/snapshot';
import { openSoloDb, stageRestore } from '../../../src/solo/database';
import { officeDeps } from '../../../src/solo/officeDeps';
import { addSampleMenu } from '../../../src/solo/sample';
import { createSoloShop, type SoloShop } from '../../../src/solo/shop';
import { startCounter } from '../../../src/solo/SoloRoot';
import { setMode } from '../../../src/shared/mode';

const PASSWORD = 'kedai aina 2026';
const MIN = 60_000;
const DAY = 86_400_000;
let clock = new Date(2026, 11, 23, 18, 0).getTime();
let db: PGlite;
let shop: SoloShop;
let ownerId: string;
let coffee: string;
const deps: Deps = { db: new PosDb('m2-counter'), now: () => new Date(clock), newId: () => crypto.randomUUID(), pinIterations: 1000 };

/** Downloads on the tablet: dated by the tablet's clock, and a removed file is gone for good. */
let files: { id: string; name: string; bytes: Uint8Array; createdAt: string }[] = [];
let n = 0;
const vault = memoryVault();
const platform: BackupPlatform = {
  vault,
  google: null,
  files: {
    canAutoSave: true,
    save: async (name, bytes) => void files.push({ id: `file-${++n}`, name, bytes, createdAt: new Date(clock).toISOString() }),
    share: async () => undefined,
    list: async () => files.map((f) => ({ id: f.id, name: f.name, createdAt: f.createdAt, good: f.bytes.length > 0 })),
    remove: async (id) => void (files = files.filter((f) => f.id !== id)),
  },
};
const service = () => new BackupService(deps, db, platform, { iterations: 1000 });

const sell = (requestId: string) =>
  completeSale(deps, {
    requestId, staffId: ownerId, tenderedSen: 2_000,
    cart: { lines: [{ lineId: 'l1', variantId: coffee, qty: 2, manualDiscount: null }], cartManualDiscount: null, voucherCode: null, paymentMethod: 'cash' },
  });
async function sync(): Promise<void> {
  const { runtime } = await startCounter(deps, db, shop);
  const s = runtime.scheduler!;
  s.start();
  for (let i = 0; i < 8; i++) {
    s.syncNow();
    await new Promise((r) => setTimeout(r, 600));
    await s.settled();
    if ((await deps.db.outbox.count()) === 0) break;
  }
  s.stop();
}
const salesOn = async (d: PGlite) => Number((await d.query<{ n: number }>('select count(*)::int as n from sales')).rows[0]!.n);

beforeAll(async () => {
  setMode({ edition: 'full', run: 'device' });
  await ensureBlankSettings(deps);
  db = await openSoloDb({ name: 'm2' });
  shop = await createSoloShop(db, { shopName: 'Kedai Aina', ownerName: 'Aina', pin: '482913', pinIterations: 1000 });
  await addSampleMenu(officeDeps(db, shop.ownerUserId, new Map()));
  await startCounter(deps, db, shop);
  await sync();
  ownerId = (await deps.db.staff.toArray())[0]!.id;
  coffee = (await deps.db.variants.toArray()).find((v) => v.name.startsWith('Coffee'))!.id;
  await openShift(deps, ownerId, 10_000);
  await sell('first');
  await sync();
});

describe('the whole shop', () => {
  it('holds: a sale made while the snapshot is read is wholly out of the backup, never half in it', async () => {
    const real = db.dumpDataDir.bind(db);
    db.dumpDataDir = async (...a) => {
      await sell('during');
      return real(...a);
    };
    const parts = await unpack(await pack(await takeSnapshot(deps.db, db)));
    db.dumpDataDir = real;
    const has = (t: string) => (parts.counter.tables[t]!.rows as { requestId?: string; receiptNo?: string }[]).length;
    expect([has('sales'), has('outbox')]).toEqual([1, 0]);
    expect((parts.counter.tables.meta!.rows as { key: string; value: unknown }[]).find((r) => r.key === 'receiptSeq')!.value).toBe(1);
    await sync();
  });

  it('[S2] restoring yesterday’s backup by mistake does not destroy today’s', async () => {
    const s = service();
    await s.setMethod('file');
    await s.setPassword(PASSWORD, '');
    expect(await s.backupNow()).toBe(true); // yesterday evening
    const yesterday = files[0]!;
    clock += 18 * 60 * MIN; // today, 12:00
    await sell('today');
    await sync();
    const sold = await salesOn(db);
    expect(await s.backupNow()).toBe(true);
    const today = files[1]!;

    // The owner picks the wrong file. The state is what RestoreScreen writes.
    clock += 5 * MIN;
    const parsed = await readBackup(yesterday.bytes);
    const opened = await openBackup(parsed, PASSWORD);
    await restoreBackup(deps, opened, {
      db: { name: 'm2' },
      backupState: {
        ...emptyState(new Date(clock).toISOString()), method: 'file', key: keyInfoOf(parsed.header),
        lastGoodAt: parsed.header.createdAt, lastSnapshotAt: parsed.header.createdAt,
      },
    });
    await vault.set(vaultEntry(parsed.header.kdf.salt, opened.key.raw));
    await db.close();
    expect(await finishPendingRestore(deps.db, 'm2')).toBe(true);
    db = await openSoloDb({ name: 'm2' });
    expect(await salesOn(db)).toBeLessThan(sold);

    // The app is open, and nobody touches it for three minutes.
    const after = service();
    await after.load();
    clock += 3 * MIN;
    await after.tick();
    expect(files.map((f) => f.id)).toContain(today.id);
  });

  it('[S1] a backup made while the clock had fallen back to 2015 is still there after it is called good', async () => {
    const right = clock;
    // Ten weeks of daily backups, thinned as the app does.
    files = Array.from({ length: 14 }, (_, i) => ({ d: i })).concat([2, 3, 4, 5, 6, 7, 8, 9].map((w) => ({ d: w * 7 }))).map(({ d }) => ({
      id: `old-${d}`, name: `TenzPOS-Kedai-Aina-${shop.shopId.slice(0, 8)}-x${d}.tenzpos`, bytes: new Uint8Array(1), createdAt: new Date(right - d * DAY).toISOString(),
    }));
    clock = new Date(2015, 0, 1, 9, 0).getTime();
    const s = service();
    await s.load();
    const before = new Set(files.map((f) => f.id));
    const good = await s.backupNow();
    const state = await s.state();
    const shown = health(new Date(clock), state.lastGoodAt, state.since);
    clock = right;
    // It says the backup is good and all is well. Then the file has to exist.
    expect({ good, shown, stored: files.some((f) => !before.has(f.id)) }).toEqual({ good: true, shown: 'ok', stored: true });
  });

  it('[S6] keeps selling into the books when a power cut took the counter’s last sale but not the server’s', async () => {
    await sync();
    const before = await dumpCounter(deps.db);
    await sell('lost-by-the-counter');
    await sync();
    const n0 = await salesOn(db);
    await replaceCounter(deps.db, before); // the counter's database comes back a moment older than the on-device server's
    await startCounter(deps, db, shop); // the app starts again, as it does after a power cut
    await sell('next-customer');
    await sync();
    expect({
      waiting: await deps.db.outbox.count(), refused: (await deps.db.syncProblems.toArray()).map((p) => p.error), added: (await salesOn(db)) - n0,
    }).toEqual({ waiting: 0, refused: [], added: 1 });
  });

  it('[S10] says so when the backup is from another database engine version', async () => {
    const tar = new Uint8Array(await (await db.dumpDataDir('none')).arrayBuffer());
    // In a tar, a file's name is at the start of a 512-byte block and its content in the next one.
    const name = new TextEncoder().encode('PG_VERSION');
    let changed = 0;
    for (let at = 0; at + 1024 <= tar.length; at += 512) {
      const head = new TextDecoder().decode(tar.subarray(at, at + 100)).replace(/\0.*$/s, '');
      if (head.endsWith('PG_VERSION') && name.length) {
        tar.set(new TextEncoder().encode('16\n'), at + 512);
        changed++;
      }
    }
    expect(changed).toBeGreaterThan(0);
    const answer = await Promise.race([
      stageRestore(new Blob([tar]), { name: 'm2-engine' }).then(() => 'opened', (e: unknown) => String(e)),
      new Promise<string>((r) => setTimeout(() => r('still waiting after 60 s'), 60_000)),
    ]);
    console.log('engine answer:', answer);
    expect(answer).toMatch(/database version|BackupError/);
  });
});
