// Cases in the merged Solo work that its own tests do not cover.
import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureBlankSettings } from '../../src/counter/db/seed';
import { PosDb } from '../../src/counter/db/schema';
import type { Deps } from '../../src/counter/services/deps';
import { DriveClient } from '../../src/solo/backup/drive';
import { passwordProblem, unpackLimit } from '../../src/solo/backup/format';
import { memoryVault, webPlatform, type BackupPlatform } from '../../src/solo/backup/platform';
import { openBackup, readBackup, restoreBackup } from '../../src/solo/backup/restore';
import { BackupService, emptyState, STATE_KEY } from '../../src/solo/backup/service';
import { BackupHealth } from '../../src/solo/backup/ui/BackupHealth';
import { RestoreScreen } from '../../src/solo/backup/ui/RestoreScreen';
import { engineMajor } from '../../src/solo/backup/snapshot';
import { startDevice } from '../../src/solo/boot';
import { openSoloDb, PG_MAJOR } from '../../src/solo/database';
import { localGateway } from '../../src/solo/gateway';
import { IdbBackend } from '../../src/solo/idbFs';
import { saveMode } from '../../src/solo/modeStore';
import { saveFailing } from '../../src/solo/saved';
import { SaveTrouble } from '../../src/solo/SaveTrouble';
import { IDLE_MS, useSetupGrant } from '../../src/solo/setupGrant';
import { createSoloShop, saveFile } from '../../src/solo/shop';
import { appMode, setMode } from '../../src/shared/mode';

// Only what a started device would draw is left out; the start itself is the app's own.
vi.mock('../../src/solo/SoloRoot', () => ({ SoloRoot: () => null, startCounter: async () => null }));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const DAY = 86_400_000;
const PASSWORD = 'kedai aina 2026';
const deps = (name: string): Deps => ({ db: new PosDb(name), now: () => new Date(), newId: () => crypto.randomUUID(), pinIterations: 1000 });
const newShop = { shopName: 'Gerai Aina', ownerName: 'Aina', pin: '482913', pinIterations: 1000 };

describe('saved means stored', () => {
  it('a write made while storage is full says so, shows the strip, and is stored once there is room', async () => {
    const db = await openSoloDb({ name: 'm-full' });
    const shop = await createSoloShop(db, newShop);
    const real = IdbBackend.prototype.apply;
    render(<SaveTrouble db={db} every={20} />);
    IdbBackend.prototype.apply = async () => {
      throw new DOMException('no room', 'QuotaExceededError');
    };
    try {
      await act(async () => {
        await expect(saveFile(db, 'logo', 'data:x')).rejects.toThrow('Not saved yet');
      });
      // The back office's own writes are told the same, as something to try again.
      const gw = localGateway(db, { userId: shop.ownerUserId });
      await act(async () => {
        await expect(gw.update('shops', { name: 'Other' }, [{ col: 'id', op: 'eq', value: shop.shopId }])).rejects.toMatchObject({ kind: 'other', message: expect.stringContaining('Not saved') });
      });
      expect(screen.getByRole('alert', { name: 'Not saved' })).toBeInTheDocument();
    } finally {
      IdbBackend.prototype.apply = real;
    }
    // Room again: it is stored without anything being tapped.
    await waitFor(() => expect(screen.queryByRole('alert', { name: 'Not saved' })).not.toBeInTheDocument(), { timeout: 5000 });
    expect(saveFailing()).toBe(false);
  });

  it('two writes at once are each answered only when their own is stored', async () => {
    const db = await openSoloDb({ name: 'm-two' });
    await db.exec('create table public.t (x int)');
    const real = IdbBackend.prototype.apply;
    let stored = 0;
    IdbBackend.prototype.apply = async function (this: IdbBackend, ...args) {
      await new Promise((r) => setTimeout(r, 50));
      await real.apply(this, args);
      stored++;
    };
    try {
      const before: number[] = [];
      await Promise.all([1, 2, 3].map(async (x) => {
        await db.query('insert into public.t values ($1)', [x]);
        before.push(stored);
      }));
      expect(before.every((n) => n > 0)).toBe(true);
    } finally {
      IdbBackend.prototype.apply = real;
    }
  });

  it('the on-device counter writes with strict durability', async () => {
    const spy = vi.spyOn(IDBDatabase.prototype, 'transaction'); // before it opens: Dexie keeps the function it finds
    const counter = new PosDb('m-strict');
    counter.strictDurability();
    await counter.meta.put({ key: 'a', value: 1 });
    const options = spy.mock.calls.map((c) => (c as unknown[])[2]);
    spy.mockRestore();
    expect(options).toContainEqual({ durability: 'strict' });
  });
});

describe('the backup', () => {
  it('knows the database version inside this app', async () => {
    const db = await openSoloDb({ name: 'm-major' });
    expect(await engineMajor(db)).toBe(PG_MAJOR);
  });

  it('refuses a password made of the shop’s name, and lets a plain phrase be', () => {
    expect(passwordProblem('GeraiAina2026', 'GeraiAina2026', '', 'Gerai Aina')).not.toBeNull();
    for (const p of ['password123', 'abcd1234', 'qwertyui', '12121212', '24122026']) expect(passwordProblem(p, p, ''), p).not.toBeNull();
    for (const p of ['kedai aina 2026', 'correct horse', 'blue cat eats 7 buns', '73920461']) expect(passwordProblem(p, p, ''), p).toBeNull();
  });

  it('stops a Drive download that is too large while it arrives', async () => {
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent++ < 1000) c.enqueue(new Uint8Array(1024));
        else c.close();
      },
    });
    const drive = new DriveClient({ get: async () => 't', invalidate: async () => undefined }, { fetch: async () => new Response(body), maxBytes: 4096 });
    await expect(drive.download('x')).rejects.toMatchObject({ problem: 'too-big' });
    expect(sent).toBeLessThan(10);
    expect(unpackLimit(100 * 1024 * 1024)).toBe(2048 * 1024 * 1024);
  });

  it('says to check the date when the last backup is dated later than today', async () => {
    const d = deps('m-date');
    await d.db.meta.put({ key: STATE_KEY, value: { ...emptyState(new Date().toISOString()), method: 'file', lastGoodAt: new Date(Date.now() + 3650 * DAY).toISOString() } });
    render(<BackupHealth service={new BackupService(d, {} as never, webPlatform())} onSetup={() => undefined} />);
    await screen.findByRole('alert', { name: 'Backup' });
    expect(document.body.textContent).toMatch(/Check the date and time/);
    expect(document.body.textContent).toMatch(/does not back up by itself/);
  });
});

describe('the set-up grant', () => {
  it('ends after five minutes without a touch, on whatever screen, and a later touch does not bring it back', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    const { result } = renderHook(() => useSetupGrant({ staffId: 'o', owner: true }));
    vi.advanceTimersByTime(IDLE_MS - 1000);
    window.dispatchEvent(new Event('pointerdown'));
    vi.advanceTimersByTime(IDLE_MS - 1000);
    expect(result.current.current('owner')).toBe('o');
    vi.advanceTimersByTime(2000);
    window.dispatchEvent(new Event('pointerdown'));
    expect(result.current.current('office')).toBeNull();
  });

  it('is not the owner’s when a manager typed the PIN, and a test sale does not make it last', () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    const { result } = renderHook(() => useSetupGrant());
    expect(result.current.current('office')).toBeNull();
    result.current.start({ staffId: 'm', owner: false });
    expect(result.current.current('office')).toBe('m');
    expect(result.current.current('owner')).toBeNull();
    result.current.hold();
    vi.advanceTimersByTime(IDLE_MS - 1000);
    window.dispatchEvent(new Event('pointerdown'));
    vi.advanceTimersByTime(2000);
    expect(result.current.current('office')).toBeNull();
  });
});

describe('restoring an event stall', () => {
  it('opens as an event stall, whatever was chosen on the new tablet', async () => {
    setMode({ edition: 'event', run: 'device' });
    const old = deps('m-event-old');
    await ensureBlankSettings(old);
    await saveMode(old, { edition: 'event', run: 'device' });
    const server = await openSoloDb({ name: 'm-event-server' });
    await createSoloShop(server, { ...newShop, edition: 'event' });
    let file: Uint8Array | null = null;
    const platform: BackupPlatform = {
      vault: memoryVault(), google: null,
      files: { canAutoSave: false, save: async () => undefined, share: async (_n, b) => void (file = b), list: async () => [], remove: async () => undefined },
    };
    const service = new BackupService(old, server, platform, { iterations: 1000 });
    await service.setPassword(PASSWORD, '');
    await service.shareCopy();

    // The new tablet: the first screen's "Restore my shop from a backup" saves the full edition.
    setMode({ edition: 'full', run: 'device' });
    const fresh = deps('m-event-new');
    await saveMode(fresh, { edition: 'full', run: 'device' });
    await restoreBackup(fresh, await openBackup(await readBackup(file!), PASSWORD));
    const root = createRoot(document.createElement('div'));
    await act(() => startDevice(fresh, root, () => undefined));
    expect(appMode().edition).toBe('event');
    root.unmount();
  });
});


describe('backups from before a restore', () => {
  it('a newer backup is pointed out before an older one is restored', async () => {
    setMode({ edition: 'full', run: 'device' });
    const d = deps('m-newer');
    await ensureBlankSettings(d);
    const server = await openSoloDb({ name: 'm-newer-server' });
    const shop = await createSoloShop(server, newShop);
    let file: Uint8Array | null = null;
    let listed: { id: string; name: string; createdAt: string; good: boolean }[] = [];
    const platform: BackupPlatform = {
      vault: memoryVault(), google: null,
      files: { canAutoSave: true, save: async () => undefined, share: async (_n, b) => void (file = b), list: async () => listed, remove: async (id) => void (listed = listed.filter((f) => f.id !== id)) },
    };
    const service = new BackupService(d, server, platform, { iterations: 1000 });
    await service.setMethod('file');
    await service.setPassword(PASSWORD, '');
    await service.shareCopy();
    listed = [{ id: 'later', name: `TenzPOS-Gerai-Aina-${shop.shopId.slice(0, 8)}-x.tenzpos`, createdAt: new Date(Date.now() + 3_600_000).toISOString(), good: true }];
    render(<RestoreScreen deps={deps('m-newer-tablet')} platform={platform} existing={false} onCancel={() => undefined} />);
    await userEvent.upload(screen.getByLabelText(/From a file/), new File([file!.slice()], 'a.tenzpos'));
    expect(await screen.findByRole('note')).toHaveTextContent('There is a newer backup of this shop');
  });

  it('are kept until the owner lets them be tidied', async () => {
    const d = deps('m-release');
    await ensureBlankSettings(d);
    const server = await openSoloDb({ name: 'm-release-server' });
    const shop = await createSoloShop(server, newShop);
    const tag = shop.shopId.slice(0, 8);
    const at = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY).toISOString();
    // Two from before the restore on one day a year ago: by age alone, one of them would go.
    // (At midday, so a run around midnight does not put them on two days.)
    const old = new Date(Date.now() - 400 * DAY);
    let listed = ['a', 'b'].map((id, i) => ({ id, name: `TenzPOS-G-${tag}-${id}.tenzpos`, createdAt: new Date(old.setHours(12, i * 10, 0, 0)).toISOString(), good: true }));
    const platform: BackupPlatform = {
      vault: memoryVault(), google: null,
      files: {
        canAutoSave: true,
        save: async (name) => void listed.push({ id: name, name, createdAt: new Date().toISOString(), good: true }),
        share: async () => undefined,
        list: async () => listed,
        remove: async (id) => void (listed = listed.filter((f) => f.id !== id)),
      },
    };
    await d.db.meta.put({ key: STATE_KEY, value: { ...emptyState(at(0)), method: 'file', line: '0badc0de', keptOlder: true } });
    // Eight newer weeks, so the old ones have no place by date.
    listed.push(...[1, 2, 3, 4, 5, 6, 7, 8].map((w) => ({ id: `n${w}`, name: `TenzPOS-G-${tag}-n${w}-L0badc0de.tenzpos`, createdAt: at(w * 7), good: true })));
    const service = new BackupService(d, server, platform, { iterations: 1000 });
    await service.setPassword(PASSWORD, '');
    expect(await service.backupNow()).toBe(true);
    expect(listed.map((f) => f.id)).toEqual(expect.arrayContaining(['a', 'b']));
    await service.releaseOlder();
    expect((await service.state()).keptOlder).toBe(false);
    expect(await service.backupNow()).toBe(true);
    expect(listed.map((f) => f.id)).not.toContain('a');
  });
});
