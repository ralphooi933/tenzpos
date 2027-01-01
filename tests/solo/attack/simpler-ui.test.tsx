// Misuse of what the simpler set-up added: the remembered PIN, the backup folder, Google Drive in a browser, the menu sheet.
import { cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { IDBKeyRange, indexedDB } from 'fake-indexeddb';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { parseImportFile } from '../../../src/backoffice/services/itemImport';
import { ensureBlankSettings } from '../../../src/counter/db/seed';
import { PosDb } from '../../../src/counter/db/schema';
import type { Deps } from '../../../src/counter/services/deps';
import { memoryVault, type BackupPlatform } from '../../../src/solo/backup/platform';
import { BackupService } from '../../../src/solo/backup/service';
import { BackupProvider } from '../../../src/solo/backup/ui/context';
import { webFolder } from '../../../src/solo/backup/webStore';
import { prune } from '../../../src/solo/backup/rules';
import { BackupStep } from '../../../src/solo/BackupStep';
import { openSoloDb } from '../../../src/solo/database';
import { createSoloShop } from '../../../src/solo/shop';
import { useSetupGrant } from '../../../src/solo/setupGrant';
import { setMode } from '../../../src/shared/mode';
import { fakeDrive } from '../fakeDrive';

const PASSWORD = 'roti canai pagi 2026';
const slow = { timeout: 30_000 };
beforeAll(() => {
  Object.assign(globalThis, { indexedDB, IDBKeyRange });
  setMode({ edition: 'full', run: 'device' });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
afterAll(() => setMode({ edition: 'full', run: 'server' }));

async function shop(name: string) {
  const deps: Deps = { db: new PosDb(name), now: () => new Date(), newId: () => crypto.randomUUID(), pinIterations: 1000 };
  await ensureBlankSettings(deps);
  const server = await openSoloDb({ name });
  await createSoloShop(server, { shopName: 'Kedai Aina', ownerName: 'Aina', pin: '482913', pinIterations: 1000 });
  return { deps, server };
}

describe('the PIN remembered during the test sale', () => {
  it('does not open the back office for another person who signs in at the counter', () => {
    const { result } = renderHook(() => useSetupGrant({ staffId: 'owner', owner: true }));
    result.current.hold();
    result.current.atCounter('owner');
    expect(result.current.current('office')).toBe('owner');
    result.current.hold();
    result.current.atCounter('cashier');
    expect(result.current.current('office')).toBeNull();
    result.current.atCounter('owner');
    expect(result.current.current('office')).toBeNull();
  });

  it('nor for a cashier who was signed in there all along', () => {
    const { result } = renderHook(() => useSetupGrant());
    result.current.atCounter('cashier');
    result.current.start({ staffId: 'owner', owner: true });
    expect(result.current.current('owner')).toBe('owner');
    result.current.hold();
    expect(result.current.current('office')).toBeNull();
  });
});

it('changing the backup password asks for the owner PIN again, whoever opened the page', async () => {
  const user = userEvent.setup();
  const { deps, server } = await shop('att-password');
  const platform: BackupPlatform = {
    vault: memoryVault(), google: null,
    files: { canAutoSave: true, save: async () => undefined, share: async () => undefined, list: async () => [], remove: async () => undefined },
  };
  const service = new BackupService(deps, server, platform, { iterations: 1000 });
  await service.setMethod('file');
  const asked: (boolean | undefined)[] = [];
  render(
    <BackupProvider value={{ service, askOwner: async (always) => (asked.push(always), true), openRestore: () => undefined }}>
      <BackupStep />
    </BackupProvider>,
  );
  const type = async (p: string) => {
    await user.type(await screen.findByLabelText(/^Backup password \(8/), p);
    await user.type(screen.getByLabelText('Type the password again'), p);
    await user.click(screen.getByRole('button', { name: 'Save password' }));
  };
  await type(PASSWORD);
  await screen.findByText('Password set ✓', {}, slow);
  const first = (await service.state()).key!.salt;
  expect(asked).toEqual([false]);
  const change = screen.getAllByRole('button', { name: /^Change/ });
  await user.click(change[change.length - 1]!);
  await type('nasi lemak petang 77');
  await waitFor(async () => expect((await service.state()).key!.salt).not.toBe(first), slow);
  expect(asked).toEqual([false, true]);
  await server.close();
});

it('a backup folder whose files all got today’s date (copied to a new stick) keeps every day', async () => {
  const days = Array.from({ length: 12 }, (_, i) => `TenzPOS-Kedai-Aina-0a1b2c3d-202612${String(i + 10)}-2100${i % 2 ? '-L0badc0de' : ''}.tenzpos`);
  vi.stubGlobal('showDirectoryPicker', async () => ({
    name: 'x',
    async *values() {
      for (const name of [...days, 'photo.jpg']) yield { kind: 'file', name, getFile: async () => ({ size: 5, lastModified: Date.now() }) };
    },
  }));
  const put = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore) { return this.count() as unknown as IDBRequest<IDBValidKey>; });
  const folder = webFolder()!;
  await folder.choose();
  put.mockRestore();
  const found = await folder.list();
  expect(found).toHaveLength(12);
  expect(found[0]!.createdAt).toBe(new Date(2026, 11, 10, 21, 0).toISOString());
  expect(prune(found)).toEqual([]);
});

it('someone at the counter cannot send the backups to their own Google Drive', async () => {
  const { deps, server } = await shop('att-drive');
  const drive = fakeDrive();
  const platform: BackupPlatform = {
    vault: memoryVault(), google: drive.tokens,
    files: { canAutoSave: false, save: async () => undefined, share: async () => undefined, list: async () => [], remove: async () => undefined },
  };
  const service = new BackupService(deps, server, platform, { iterations: 1000, drive: { fetch: drive.fetch, sleep: async () => undefined } });
  await service.setMethod('drive');
  await service.setPassword(PASSWORD, '');
  expect(await service.openDrive()).toBe(true);
  const good = (await service.state()).lastGoodAt;
  drive.account.id = 'the-cashier';
  expect(await service.openDrive()).toBe(false);
  expect(drive.backups()).toHaveLength(1);
  expect(drive.invalidated).not.toHaveLength(0);
  expect(await service.state()).toMatchObject({ lastGoodAt: good, lastError: expect.stringMatching(/another Google account/) });
  // The owner chooses it again, with their PIN: that account is the one from then on.
  await service.setMethod('drive');
  expect(await service.openDrive()).toBe(true);
  await server.close();
});

it('a broken menu sheet is refused at once, not after minutes', async () => {
  const at = performance.now();
  await expect(parseImportFile({ name: 'a.csv', bytes: new TextEncoder().encode(`${'('.repeat(150_000)}\nx`) })).rejects.toThrow(/unknown column/);
  expect(performance.now() - at).toBeLessThan(2000);
});
