// What the owner sees: the guide's backup step, the health line and banner, and restoring (with the RESTORE confirmation).
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { IDBKeyRange, indexedDB } from 'fake-indexeddb';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ensureBlankSettings } from '../../src/counter/db/seed';
import { PosDb } from '../../src/counter/db/schema';
import { createPrintService } from '../../src/counter/printing/service';
import type { Deps } from '../../src/counter/services/deps';
import { memoryVault, webPlatform, type BackupPlatform } from '../../src/solo/backup/platform';
import { BackupService, emptyState, STATE_KEY } from '../../src/solo/backup/service';
import { BackupHealth } from '../../src/solo/backup/ui/BackupHealth';
import { RestoreScreen } from '../../src/solo/backup/ui/RestoreScreen';
import { BackupStep, WARNING } from '../../src/solo/BackupStep';
import { BackupProvider } from '../../src/solo/backup/ui/context';
import { CLEARING_DELETES_SHOP } from '../../src/solo/persist';
import { openSoloDb, pendingRestore } from '../../src/solo/database';
import { createSoloShop } from '../../src/solo/shop';
import { FirstChoice } from '../../src/solo/FirstChoice';
import { SoloRoot } from '../../src/solo/SoloRoot';
import { setMode } from '../../src/shared/mode';
import { fakeDrive } from './fakeDrive';

// These screens are the tablet's; `on.computer` shows them as in a computer's browser.
const on = vi.hoisted(() => ({ computer: false }));
vi.mock('../../src/counter/native/platform', async (original) => ({
  ...(await original<typeof import('../../src/counter/native/platform')>()),
  onComputer: () => on.computer,
  deviceWord: () => (on.computer ? 'computer' : 'tablet'),
}));

beforeAll(() => {
  Object.assign(globalThis, { indexedDB, IDBKeyRange });
  setMode({ edition: 'full', run: 'device' });
});
afterEach(() => {
  cleanup();
  on.computer = false;
});
afterAll(() => setMode({ edition: 'full', run: 'server' }));

const realDeps = (name: string): Deps => ({ db: new PosDb(name), now: () => new Date(), newId: () => crypto.randomUUID(), pinIterations: 1000 });
const slow = { timeout: 30_000 };
// Not the shop's name and a year: the screen refuses that (it is in the file's readable header).
const PASSWORD = 'roti canai pagi 2026';
const saved: Uint8Array[] = [];
const platform: BackupPlatform = {
  vault: memoryVault(),
  google: null,
  files: { canAutoSave: true, save: async (_n, b) => void saved.push(b), share: async () => undefined, list: async () => [], remove: async () => undefined },
};

async function enterPin(user: ReturnType<typeof userEvent.setup>, box: HTMLElement, pin: string) {
  for (const d of pin) await user.click(within(box).getByRole('button', { name: d }));
}

let db: Awaited<ReturnType<typeof openSoloDb>>;
let deps: Deps;

describe('backup in the setup guide, then restore', () => {
  it('chooses a place, sets a password with the warning, makes the first backup and shows it on the counter', async () => {
    const user = userEvent.setup();
    deps = realDeps('bui');
    await ensureBlankSettings(deps);
    db = await openSoloDb({ name: 'bui' });
    render(
      <SoloRoot deps={deps} db={db} running={null} logos={new Map()} onBack={() => undefined} platform={platform}
        printService={createPrintService(deps, () => { throw new Error('no printer'); }, { appVersion: 'test' })} />,
    );
    // The first screen of the on-device shop also offers a restore.
    expect(screen.getByRole('button', { name: 'Restore my shop from a backup' })).toBeInTheDocument();
    await user.type(screen.getByLabelText('Shop name'), 'Kedai Aina');
    await user.type(screen.getByLabelText('Your name'), 'Aina');
    await user.type(screen.getByLabelText('Owner PIN (6 numbers)'), '482913');
    await user.type(screen.getByLabelText('Type the PIN again'), '482913');
    await user.click(screen.getByRole('button', { name: 'Create my shop' }));

    await screen.findByRole('region', { name: 'Setup' }, slow);
    await user.click(screen.getByRole('button', { name: 'All steps' }));
    await user.click(within(screen.getByRole('list', { name: 'Setup steps' })).getByRole('button', { name: /Set up backup/ }));
    await screen.findByRole('region', { name: 'Choose a place' }, slow);
    // What this build cannot do is not shown, and a later step waits for the one before.
    expect(screen.queryByRole('button', { name: /Google Drive/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Make my first backup' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /A file/ }));
    await screen.findByText(WARNING, {}, slow);
    await user.type(screen.getByLabelText(/^Backup password \(8/), PASSWORD);
    await user.type(screen.getByLabelText('Type the password again'), PASSWORD);
    await user.type(screen.getByLabelText('Hint to remind you (optional)'), 'the shop');
    await user.click(screen.getByRole('button', { name: 'Save password' }));
    await screen.findByText('Password set ✓', {}, slow);
    // The hint asks for the PIN even now.
    await user.click(screen.getByRole('button', { name: 'Show my backup password hint' }));
    await enterPin(user, await screen.findByRole('dialog', { name: 'Owner PIN' }), '482913');
    expect(await screen.findByText('Your hint: the shop', {}, slow)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Make my first backup' }));
    await screen.findByRole('button', { name: 'Back up now' }, slow);
    expect(saved).toHaveLength(1);
    await screen.findByText('This step is done. Well done!', {}, slow);

    await user.click(screen.getByRole('button', { name: 'Back to counter' }));
    await enterPin(user, await screen.findByRole('main', {}, slow), '482913');
    await waitFor(() => expect(screen.getByRole('status', { name: 'Backup' })).toHaveTextContent(/Last backup: today \d\d:\d\d ✓/), slow);
    expect(JSON.stringify(await deps.db.meta.toArray())).not.toContain(PASSWORD);
  });

  it('restores over a shop only with the right password, the owner PIN and the word RESTORE', async () => {
    const user = userEvent.setup();
    const onDone = vi.fn();
    const onBegin = vi.fn(() => () => undefined);
    render(<RestoreScreen deps={deps} platform={platform} existing onCancel={() => undefined} onDone={onDone} onBegin={onBegin} options={{ db: { name: 'bui' } }} />);
    expect(screen.queryByRole('button', { name: 'From Google Drive' })).not.toBeInTheDocument();

    await user.upload(screen.getByLabelText(/From a file/), new File(['not a backup'], 'x.tenzpos'));
    await screen.findByText(/not a TenzPOS backup/);

    await user.upload(screen.getByLabelText(/From a file/), new File([saved[0] as Uint8Array<ArrayBuffer>], 'a.tenzpos'));
    await screen.findByLabelText('Backup password', {}, slow);
    await user.click(screen.getByRole('button', { name: 'Show my backup password hint' }));
    expect(screen.getByText('Your hint: the shop')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Backup password'), 'wrong password');
    await user.click(screen.getByRole('button', { name: 'Open backup' }));
    await screen.findByText(/not the backup password/, {}, slow);

    await user.clear(screen.getByLabelText('Backup password'));
    await user.type(screen.getByLabelText('Backup password'), PASSWORD);
    await user.click(screen.getByRole('button', { name: 'Open backup' }));
    await screen.findByRole('form', { name: 'Confirm restore' }, slow);
    const go = screen.getByRole('button', { name: 'Restore my shop' });
    expect(go).toBeDisabled();
    await user.type(screen.getByLabelText('Owner PIN'), '111222');
    await user.type(screen.getByLabelText('Type RESTORE to go ahead'), 'restore');
    expect(go).toBeDisabled();
    await user.clear(screen.getByLabelText('Type RESTORE to go ahead'));
    await user.type(screen.getByLabelText('Type RESTORE to go ahead'), 'RESTORE');
    await user.click(go);
    await screen.findByText('That is not the owner PIN.', {}, slow);
    expect(onBegin).not.toHaveBeenCalled();
    expect(await pendingRestore('bui')).toBeUndefined();

    await user.clear(screen.getByLabelText('Owner PIN'));
    await user.type(screen.getByLabelText('Owner PIN'), '482913');
    await user.click(screen.getByRole('button', { name: 'Restore my shop' }));
    await waitFor(() => expect(onDone).toHaveBeenCalled(), slow);
    expect(onBegin).toHaveBeenCalled();
    expect(await pendingRestore('bui')).toBeTruthy();
    await db.close();
  });

  it('restores on a new tablet from Google Drive without asking for a PIN', async () => {
    const user = userEvent.setup();
    const drive = fakeDrive();
    const fresh = realDeps('bui-new');
    await ensureBlankSettings(fresh);
    const { DriveClient } = await import('../../src/solo/backup/drive');
    await new DriveClient(drive.tokens, { fetch: drive.fetch }).upload(saved[0] as Uint8Array<ArrayBuffer>, {
      name: 'a.tenzpos', shopId: 's', shopName: 'Kedai Aina', createdAt: new Date().toISOString(),
    });
    const onDone = vi.fn();
    render(
      <RestoreScreen deps={fresh} platform={{ ...platform, google: drive.tokens }} existing={false} onCancel={() => undefined}
        onDone={onDone} options={{ db: { name: 'bui-new' }, drive: { fetch: drive.fetch } }} />,
    );
    await user.click(screen.getByRole('button', { name: 'From Google Drive' }));
    const list = await screen.findByRole('list', { name: 'Backups in Google Drive' });
    await user.click(within(list).getByRole('button', { name: /Kedai Aina · today/ }));
    await user.type(await screen.findByLabelText('Backup password', {}, slow), PASSWORD);
    await user.click(screen.getByRole('button', { name: 'Open backup' }));
    await screen.findByRole('form', { name: 'Confirm restore' }, slow);
    expect(screen.queryByLabelText('Owner PIN')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Restore my shop' }));
    await waitFor(() => expect(onDone).toHaveBeenCalled(), slow);
    expect(await pendingRestore('bui-new')).toBeTruthy();
  });

  it('offers the restore on the very first screen', async () => {
    const user = userEvent.setup();
    const onRestore = vi.fn();
    render(<FirstChoice onChoose={() => undefined} onRestore={onRestore} />);
    await user.click(screen.getByRole('button', { name: /Restore my shop from a backup/ }));
    expect(onRestore).toHaveBeenCalled();
  });
});

describe('on a computer', () => {
  it('offers a file, hides what cannot work, and warns about clearing browsing data', async () => {
    on.computer = true;
    const service = new BackupService(realDeps('bui-computer'), undefined as never, webPlatform());
    render(
      <BackupProvider value={{ service, askOwner: async () => true, openRestore: () => undefined }}>
        <BackupStep />
      </BackupProvider>,
    );
    expect(await screen.findByText(CLEARING_DELETES_SHOP)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Google Drive/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /A file.*USB stick/ })).toBeEnabled();
    expect(document.body.textContent).not.toContain('tablet');
  });

  it('saves in a folder chosen once, keeps the key, and asks for one tap after the browser was closed', async () => {
    on.computer = true;
    const files = new Map<string, Uint8Array>();
    let permission: PermissionState = 'granted';
    class Dir {
      kind = 'directory';
      name = 'TenzPOS backup';
      async queryPermission() { return permission; }
      async requestPermission() { return (permission = 'granted'); }
      async removeEntry(n: string) { files.delete(n); }
      async getFileHandle(n: string) {
        if (permission !== 'granted') throw new DOMException('no', 'NotAllowedError');
        return {
          createWritable: async () => ({ write: async (b: Uint8Array) => void files.set(n, b), close: async () => undefined, abort: async () => undefined }),
          getFile: async () => ({ size: files.get(n)!.byteLength }),
        };
      }
      async *values() {
        for (const [name, b] of files) yield { kind: 'file', name, getFile: async () => ({ size: b.byteLength, lastModified: Date.now() }) };
      }
    }
    let closed = true;
    vi.stubGlobal('showDirectoryPicker', async () => {
      if (closed) throw new DOMException('closed', 'AbortError');
      return new Dir();
    });
    try {
      const user = userEvent.setup();
      const folderDeps = realDeps('bui-folder');
      const server = await openSoloDb({ name: 'bui-folder' });
      await createSoloShop(server, { shopName: 'Kedai Aina', ownerName: 'Aina', pin: '482913', pinIterations: 1000 });
      const service = new BackupService(folderDeps, server, webPlatform(), { iterations: 1000 });
      render(
        <BackupProvider value={{ service, askOwner: async () => true, openRestore: () => undefined }}>
          <BackupStep />
        </BackupProvider>,
      );
      // Nothing counts as chosen before a folder is: not for a shop that saved loose files before, nor when the window is closed.
      await service.setMethod('file');
      await user.click(await screen.findByRole('button', { name: /A folder/ }));
      await waitFor(() => expect(screen.getByRole('button', { name: /A folder/ })).toBeEnabled());
      expect(screen.getAllByText('Do step 1 first.')).toHaveLength(2);
      expect(screen.queryByLabelText(/^Backup password/)).not.toBeInTheDocument();
      closed = false;
      await user.click(screen.getByRole('button', { name: /A folder/ }));
      await screen.findByText('The folder “TenzPOS backup”');
      await user.type(await screen.findByLabelText(/^Backup password \(8/), PASSWORD);
      await user.type(screen.getByLabelText('Type the password again'), PASSWORD);
      await user.click(screen.getByRole('button', { name: 'Save password' }));
      await user.click(await screen.findByRole('button', { name: 'Make my first backup' }, slow));
      await screen.findByText(/Last backup: today/, {}, slow);
      expect([...files.keys()]).toHaveLength(1);
      expect(screen.getByText(/Don’t delete, rename or move them/)).toBeInTheDocument();

      // The browser takes its leave back: said in plain words, and one tap carries on.
      permission = 'denied';
      await service.backupNow();
      expect((await service.state()).lastError).toMatch(/backup folder cannot be opened/);
      await user.click(await screen.findByRole('button', { name: 'Keep saving in “TenzPOS backup”' }));
      await waitFor(() => expect(service.platform.files.canAutoSave).toBe(true));

      // The key is there after a restart, and cannot be read out.
      const next = new BackupService(folderDeps, server, { ...webPlatform(), files: service.platform.files }, { iterations: 1000 });
      service.platform.files.folder!.load = async () => undefined;
      await next.load();
      expect(next.unlocked).toBe(true);
      const kept = await next.platform.vault.key!();
      expect(kept!.key.extractable).toBe(false);
      await server.close();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('the backup banner', () => {
  it('is quiet when fresh, yellow after 2 days and red after 7, with Back up now', async () => {
    const user = userEvent.setup();
    const health = realDeps('bui-health');
    const service = new BackupService(health, undefined as never, webPlatform());
    const onSetup = vi.fn();
    const show = async (days: number) => {
      const at = new Date(Date.now() - days * 86_400_000).toISOString();
      await health.db.meta.put({ key: STATE_KEY, value: { ...emptyState(at), lastGoodAt: at } });
    };
    await show(1);
    render(<BackupHealth service={service} onSetup={onSetup} />);
    expect(await screen.findByRole('status', { name: 'Backup' })).toHaveTextContent('Last backup:');
    await show(3);
    const warn = await screen.findByRole('alert', { name: 'Backup' });
    expect(warn).toHaveTextContent('more than 2 days');
    expect(warn.className).toContain('border-warn');
    await show(8);
    await waitFor(() => expect(screen.getByRole('alert', { name: 'Backup' }).className).toContain('border-danger'));
    await user.click(screen.getByRole('button', { name: 'Back up now' }));
    // Nothing is set up yet, so one tap opens the backup step.
    expect(onSetup).toHaveBeenCalled();
  });
});
