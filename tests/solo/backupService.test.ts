// The service on a real on-device database: when it runs, where it saves, and what is (never) written down.
import { IDBKeyRange, indexedDB } from 'fake-indexeddb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureBlankSettings } from '../../src/counter/db/seed';
import { PosDb } from '../../src/counter/db/schema';
import type { Deps } from '../../src/counter/services/deps';
import { memoryVault, type BackupPlatform } from '../../src/solo/backup/platform';
import { BackupService } from '../../src/solo/backup/service';
import { openSoloDb } from '../../src/solo/database';
import { createSoloShop } from '../../src/solo/shop';
import { setMode } from '../../src/shared/mode';
import { setSelling } from '../../src/shared/selling';
import { fakeDrive } from './fakeDrive';

const PASSWORD = 'kedai aina 2026';
let clock = new Date(2026, 11, 24, 9, 0).getTime();
const HOUR = 3600_000;
let db: Awaited<ReturnType<typeof openSoloDb>>;
let deps: Deps;
const drive = fakeDrive();
const vault = memoryVault();
const saved: { name: string; bytes: Uint8Array }[] = [];
const platform: BackupPlatform = {
  vault,
  google: drive.tokens,
  files: {
    canAutoSave: true,
    save: async (name, bytes) => void saved.push({ name, bytes }),
    share: async (name, bytes) => void saved.push({ name, bytes }),
    list: async () => saved.map((s, i) => ({ id: String(i), name: s.name, createdAt: new Date(clock).toISOString(), good: true })),
    remove: async () => undefined,
  },
};
let pauses = 0;
// Every upload made, including those binned since (two on one day keep only the newer).
const uploads = () => drive.files.filter((f) => f.appProperties);
const make = () => new BackupService(deps, db, platform, {
  iterations: 1000,
  drive: { fetch: drive.fetch, sleep: async () => undefined },
  pause: async () => {
    if (++pauses > 2) setSelling(false);
  },
});

beforeAll(async () => {
  Object.assign(globalThis, { indexedDB, IDBKeyRange });
  setMode({ edition: 'full', run: 'device' });
  deps = { db: new PosDb('svc-counter'), now: () => new Date(clock), newId: () => crypto.randomUUID(), pinIterations: 1000 };
  await ensureBlankSettings(deps);
  db = await openSoloDb({ name: 'svc' });
  await createSoloShop(db, { shopName: 'Kedai Aina', ownerName: 'Aina', pin: '482913', pinIterations: 1000 });
});
afterAll(async () => {
  setSelling(false);
  await db.close();
});

const shiftClosed = (id: string) => deps.db.shifts.put({
  id, openedAt: new Date(clock - HOUR).toISOString(), openedBy: 'a', openingFloatSen: 0, closedAt: new Date(clock).toISOString(),
  closedBy: 'a', countedCashSen: 0, expectedCashSen: 0, editedBy: null,
});

/** Every value in every IndexedDB database the app wrote, plus web storage, as one string. */
async function everythingStored(): Promise<string> {
  const rows: unknown[] = [];
  for (const t of deps.db.tables) rows.push(...(await t.toArray()));
  for (let i = 0; i < localStorage.length; i++) rows.push(localStorage.getItem(localStorage.key(i)!));
  for (let i = 0; i < sessionStorage.length; i++) rows.push(sessionStorage.getItem(sessionStorage.key(i)!));
  rows.push((await db.query('select * from solo.files')).rows);
  return JSON.stringify(rows);
}

describe('the backup service', () => {
  it('does nothing until it is set up, then backs up after a shift and once a day, never during a sale', async () => {
    const service = make();
    await service.load();
    await shiftClosed('s0');
    await service.tick();
    expect(uploads()).toHaveLength(0);

    await service.setMethod('drive');
    await service.setPassword(PASSWORD, 'my cat');
    await service.tick();
    expect(uploads()).toHaveLength(1);
    expect(await service.state()).toMatchObject({ lastError: null, lastGoodAt: new Date(clock).toISOString() });

    // Nothing more until something happens.
    clock += HOUR;
    await service.tick();
    expect(uploads()).toHaveLength(1);

    // A shift closes during a sale: nothing. After it: one.
    clock += 60_000;
    await shiftClosed('s1');
    setSelling(true);
    await service.tick();
    expect(uploads()).toHaveLength(1);
    setSelling(false);
    await service.tick();
    expect(uploads()).toHaveLength(2);
    expect(drive.backups()).toHaveLength(1);

    // The next day, only once nobody has touched the tablet for a while.
    clock += 24 * HOUR;
    window.dispatchEvent(new Event('pointerdown'));
    service.start(1_000_000);
    window.dispatchEvent(new Event('pointerdown'));
    await service.tick();
    expect(uploads()).toHaveLength(2);
    clock += 3 * 60_000;
    await service.tick();
    expect(uploads()).toHaveLength(3);
    service.stop();
  });

  it('pauses a running backup while a sale is going on', async () => {
    const service = make();
    await service.load();
    pauses = 0;
    setSelling(true);
    expect(await service.backupNow()).toBe(true);
    expect(pauses).toBe(3);
  });

  it('writes neither the password nor the key anywhere but the secure store', async () => {
    const stored = await everythingStored();
    const key = (JSON.parse((await vault.get())!) as { key: string }).key;
    expect(stored).not.toContain(PASSWORD);
    expect(stored).not.toContain(key);
    expect(await vault.get()).not.toContain(PASSWORD);
    // The key kept by the tablet opens the next run; a wrong one (another password's) is not used.
    expect((await (async () => { const s = make(); await s.load(); return s; })()).unlocked).toBe(true);
    await vault.set(JSON.stringify({ salt: 'other', key }));
    const locked = make();
    await locked.load();
    expect(locked.unlocked).toBe(false);
    await expect(locked.unlock('wrong password')).rejects.toMatchObject({ problem: 'wrong-password' });
    await locked.unlock(PASSWORD);
    expect(locked.unlocked).toBe(true);
  });

  it('keeps the failure in plain words and recovers', async () => {
    const service = make();
    await service.load();
    drive.faults.push(...Array.from({ length: 30 }, () => ({ on: 'GET api', fault: 'network' as const })));
    const good = (await service.state()).lastGoodAt;
    clock += HOUR;
    expect(await service.backupNow()).toBe(false);
    expect(await service.state()).toMatchObject({ lastGoodAt: good });
    expect((await service.state()).lastError).toMatch(/internet/);
    drive.faults.length = 0;
    expect(await service.backupNow()).toBe(true);
    expect((await service.state()).lastError).toBeNull();
  });

  it('saves to a file, and counts a shared copy only when the owner says it was saved', async () => {
    const service = make();
    await service.load();
    await service.setMethod('file');
    clock += HOUR;
    expect(await service.backupNow()).toBe(true);
    expect(saved.at(-1)!.name).toMatch(/^TenzPOS-Kedai-Aina-.{8}-\d{8}-\d{4}\.tenzpos$/);
    const before = (await service.state()).lastGoodAt;
    clock += HOUR;
    const copy = await service.shareCopy();
    expect((await service.state()).lastGoodAt).toBe(before);
    await service.confirmShared(copy);
    expect((await service.state()).lastGoodAt).toBe(copy.createdAt);
  });
});
